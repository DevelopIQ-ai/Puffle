export const DESKTOP_WALLPAPER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080" viewBox="0 0 1920 1080">
<defs>
  <linearGradient id="sky" x2=".7" y2="1"><stop stop-color="#edf0f4"/><stop offset="1" stop-color="#d8e1ea"/></linearGradient>
  <linearGradient id="far" x2=".4" y2="1"><stop stop-color="#e7ecf1"/><stop offset="1" stop-color="#bdccd9"/></linearGradient>
  <linearGradient id="near" x2=".8" y2="1"><stop stop-color="#f6f7f8"/><stop offset="1" stop-color="#ced8e1"/></linearGradient>
  <radialGradient id="light"><stop stop-color="#fff" stop-opacity=".8"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
  <filter id="grain"><feTurbulence type="fractalNoise" baseFrequency=".7" numOctaves="3" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/><feComponentTransfer><feFuncA type="linear" slope=".07"/></feComponentTransfer><feBlend in="SourceGraphic" mode="soft-light"/></filter>
</defs>
<g filter="url(#grain)">
  <path fill="url(#sky)" d="M0 0h1920v1080H0z"/>
  <ellipse fill="url(#light)" cx="450" cy="120" rx="1050" ry="850"/>
  <path fill="url(#far)" d="M0 800C440 860 730 420 1160 490s530 90 760-220v810H0z"/>
  <path fill="url(#near)" d="M0 530c360-140 520 260 940 290s660-240 980-130v390H0z"/>
</g></svg>`;

/** Apply each default once, leaving subsequent desktop customization alone. */
export function desktopAppearanceCommand(display: string): string {
  return `sh <<'PUFFLE_DESKTOP_APPEARANCE'
(
  command -v xfconf-query >/dev/null 2>&1 || exit 0
  export DISPLAY=${display}
  appearance="$HOME/.config/puffle/desktop-v1"
  [ ! -f "$appearance/applied" ] || [ ! -f "$appearance/controls-applied" ] || exit 0
  session=$(pgrep -u "$(id -u)" -x xfce4-session | head -n 1)
  if [ -n "$session" ] && [ -r "/proc/$session/environ" ]; then
    bus=$(tr '\\0' '\\n' < "/proc/$session/environ" | sed -n 's/^DBUS_SESSION_BUS_ADDRESS=//p' | head -n 1)
    [ -z "$bus" ] || export DBUS_SESSION_BUS_ADDRESS="$bus"
  fi
  mkdir -p "$appearance" || exit 0
  if [ ! -f "$appearance/controls-applied" ]; then
    xfconf-query -c xfce4-desktop -p /desktop-icons/style -n -t int -s 2 || exit 0
    xfconf-query -c xfce4-panel -p /panels/panel-1/autohide-behavior -n -t int -s 0 || exit 0
    touch "$appearance/controls-applied" || exit 0
  fi
  [ ! -f "$appearance/applied" ] || exit 0
  properties=$(xfconf-query -c xfce4-desktop -l 2>/dev/null | grep -E '/(last-image|image-path|last-single-image)$')
  monitors=$(xrandr --query 2>/dev/null | awk '$2 == "connected" { print $1 }')
  [ -n "$properties$monitors" ] || exit 0
  workspaces=$(xprop -root _NET_NUMBER_OF_DESKTOPS 2>/dev/null | awk '{ print $NF }')
  case "$workspaces" in ''|*[!0-9]*|0) workspaces=1 ;; esac
  screen=0
  case "$DISPLAY" in *.*) screen=$(printf '%s' "$DISPLAY" | cut -d . -f 2) ;; esac
  cat > "$appearance/wallpaper.svg" <<'PUFFLE_WALLPAPER'
${DESKTOP_WALLPAPER_SVG}
PUFFLE_WALLPAPER
  for monitor in $monitors; do
    workspace=0
    while [ "$workspace" -lt "$workspaces" ]; do
      backdrop="/backdrop/screen$screen/monitor$monitor/workspace$workspace"
      xfconf-query -c xfce4-desktop -p "$backdrop/last-image" -n -t string -s "$appearance/wallpaper.svg" || exit 0
      xfconf-query -c xfce4-desktop -p "$backdrop/image-style" -n -t int -s 5 || true
      workspace=$((workspace + 1))
    done
  done
  for property in $properties; do
    xfconf-query -c xfce4-desktop -p "$property" -s "$appearance/wallpaper.svg" || exit 0
    style=$(dirname "$property")/image-style
    xfconf-query -c xfce4-desktop -p "$style" -n -t int -s 5 || true
  done
  xfdesktop --reload >/dev/null 2>&1 || true
  touch "$appearance/applied"
) || true
PUFFLE_DESKTOP_APPEARANCE`;
}
