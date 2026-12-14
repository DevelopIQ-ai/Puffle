// The stripped PATH can find an old or incomplete Node install. Select a
// complete toolchain even when its PATH-resolved node already passes the gate.
// runner.py puts tools/ ahead of the system directories for setup and execution.
export function nodeBootstrap(directories = `"$(dirname "$(command -v node || printf /nonexistent/node)")" /usr/local/share/nvm/versions/node/v*/bin /usr/local/share/nvm/current/bin /usr/local/nvm/current/bin /opt/node/bin /opt/nodejs/bin`) {
  return `for dir in ${directories}; do
  [ -x "\${dir}/node" ] && [ -x "\${dir}/npm" ] && [ -x "\${dir}/npx" ] || continue
  "\${dir}/node" -e 'process.exit(Number(process.versions.node.split(".")[0]) < 24 ? 1 : 0)' 2>/dev/null || continue
  for tool in node npm npx; do ln -sf "\${dir}/\${tool}" "tools/\${tool}"; done
  break
done
[ -x tools/node ] || { echo 'a node skill needs node >= 24 with npm and npx in the computer image' >&2; exit 1; }`;
}
