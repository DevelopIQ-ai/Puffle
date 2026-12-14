import type { ReactElement, ReactNode, SVGProps } from "react";
import {
  AlignLeft,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  AtSign,
  Blocks,
  Bold,
  Brain,
  Building2,
  Cable,
  Calendar,
  Car,
  ChartColumn,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Circle,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  CircleX,
  ClipboardCheck,
  Clock,
  Coins,
  Compass,
  Contrast,
  Copy,
  CornerDownRight,
  Cpu,
  CreditCard,
  DollarSign,
  Download,
  Ellipsis,
  EllipsisVertical,
  Eye,
  EyeOff,
  File,
  FileCode,
  FileImage,
  FileText,
  FileUp,
  FlaskConical,
  Folder,
  FolderOpen,
  FolderUp,
  Gauge,
  Gift,
  Globe,
  Hash,
  Heart,
  History,
  House,
  Image,
  Info,
  Italic,
  KeyRound,
  ListFilter,
  LoaderCircle,
  Lock,
  Mail,
  MapPin,
  Menu,
  Mic,
  Minus,
  MousePointer2,
  Package,
  Pause,
  Pencil,
  Phone,
  Plane,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCw,
  ScrollText,
  Search,
  Send,
  Settings,
  Settings2,
  Shield,
  ShieldCheck,
  Sigma,
  Sparkles,
  Square,
  Star,
  Sun,
  Tag,
  Target,
  ThumbsDown,
  ThumbsUp,
  TrainFront,
  TrendingDown,
  TrendingUp,
  TriangleAlert,
  Undo2,
  Unplug,
  Upload,
  UserPlus,
  UtensilsCrossed,
  Volume2,
  Webhook,
  Wifi,
  Workflow,
  Wrench,
  X,
  Zap,
  type LucideIcon
} from "lucide-react";

/**
 * Every icon puffle draws: one drawing per meaning, all on a 24 grid with the same stroke.
 * Each renders `data-icon` with its name, so markup and tests can tell icons apart.
 */

export type IconProps = Omit<SVGProps<SVGSVGElement>, "strokeWidth"> & { size?: number | string };
export type IconComponent = (props: IconProps) => ReactElement;

const STROKE = 1.75;

function drawn(name: string, paths: ReactNode): IconComponent {
  return function DrawnIcon({ size = 24, ...props }) {
    return (
      <svg
        aria-hidden
        data-icon={name}
        fill="none"
        height={size}
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={STROKE}
        viewBox="0 0 24 24"
        width={size}
        {...props}
      >
        {paths}
      </svg>
    );
  };
}

function lucide(name: string, Glyph: LucideIcon): IconComponent {
  return function LucideGlyph(props) {
    return <Glyph data-icon={name} strokeWidth={STROKE} {...props} />;
  };
}

// Drawn for puffle.
export const AgentIcon = drawn("agent",
  <>
    <rect height="17" rx="3.5" width="17" x="3.5" y="3.5" />
    <path d="M9 9.6V12M15 9.6V12" />
  </>
);
/** The agent avatar as a line icon: its round body under the tuft, with two eyes. */
export const AgentAvatarIcon = drawn("agent-avatar",
  <>
    <path d="M3.53 14.51a8.48 7.12 0 0 0 16.95 0c0-2.03-.68-3.84-1.92-5.2 1.47-.45 2.6-1.47 3.05-3.05-1.81-.56-3.62-.34-5.08.56.34-1.69 0-3.39-1.02-4.75C13.92 2.98 12.68 4.11 12 5.58 11.32 4.11 10.08 2.98 8.5 2.08 7.48 3.43 7.14 5.13 7.48 6.82c-1.47-.9-3.28-1.13-5.08-.56.45 1.58 1.58 2.6 3.05 3.05-1.24 1.36-1.92 3.16-1.92 5.2z" />
    <path d="M9.46 12.7v2.6M14.54 12.7v2.6" />
  </>
);
export const BookIcon = drawn("book",
  <>
    <path d="M4 4.5A1.5 1.5 0 0 1 5.5 3H19v15.5H5.5A1.5 1.5 0 0 0 4 20z" />
    <path d="M8 7h7M8 10.5h5" />
  </>
);
export const ComposeIcon = drawn("compose",
  <>
    <path d="M13 4.5H6.5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V11" />
    <path d="M17.2 3.3a1.9 1.9 0 0 1 2.7 2.7l-7.4 7.4-3.4.7.7-3.4z" />
  </>
);
export const MonitorIcon = drawn("monitor",
  <>
    <rect height="13" rx="2" width="19" x="2.5" y="4" />
    <path d="M9 21h6M12 17v4" />
  </>
);
export const PanelIcon = drawn("panel",
  <>
    <rect height="16" rx="2.5" width="18" x="3" y="4" />
    <path d="M9.5 4v16" />
  </>
);
/** One outline with two knobs, because a drawn plug collapses into a letter at 16px. */
export const PluginIcon = drawn("plugin",
  <path d="M10 4.5a1.9 1.9 0 1 1 3.8 0V6H18a1 1 0 0 1 1 1v4.1h1.5a1.9 1.9 0 1 1 0 3.8H19V19a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h4z" />
);
export const ShareIcon = drawn("share", <path d="m14 5 6 6-6 6M20 11h-8a8 8 0 0 0-8 8" />);
export const SignOutIcon = drawn("sign-out",
  <path d="M14 4.5H6.5A1.5 1.5 0 0 0 5 6v12a1.5 1.5 0 0 0 1.5 1.5H14M16 8.5l3.5 3.5-3.5 3.5M9.5 12h10" />
);
/** The plain can, without the lines lucide now draws inside it. */
export const TrashIcon = drawn("trash", <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />);

// Phosphor shapes, redrawn as strokes on the 24 grid.
export const BadgeDollarIcon = drawn("badge-dollar",
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 6.75v1.5M12 15.75v1.5M9.75 15.75h3.375a1.875 1.875 0 0 0 0-3.75h-2.25a1.875 1.875 0 0 1 0-3.75h3.375" />
  </>
);
export const ChatIcon = drawn("chat",
  <path d="M7.49 19.79a9 9 0 1 0-3.28-3.28L3.04 20.01a.75.75 0 0 0 .95.95z" />
);
export const CircleOffIcon = drawn("circle-off",
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="m5.64 5.64 12.72 12.72" />
  </>
);
export const CodeIcon = drawn("code", <path d="M6 8.25 1.5 12 6 15.75M18 8.25 22.5 12 18 15.75M15 3.75 9 20.25" />);
export const ExternalLinkIcon = drawn("external-link",
  <path d="M20.25 9.75v-6h-6M12.75 11.25l7.5-7.5M17.25 12.75v6.75a.75.75 0 0 1-.75.75h-12a.75.75 0 0 1-.75-.75v-12a.75.75 0 0 1 .75-.75h6.75" />
);
export const FileArchiveIcon = drawn("file-archive",
  <path d="M4.5 10.5V3.75A.75.75 0 0 1 5.25 3h9l5.25 5.25v2.25M14.25 3v5.25h5.25M5.25 14.25h3l-3 5.25h3M12 14.25v5.25M15.75 19.5v-5.25h1.5a1.875 1.875 0 0 1 0 3.75h-1.5" />
);
export const LinkIcon = drawn("link",
  <path d="M9 15l6-6M10.5 7.14l2.82-2.82a4.5 4.5 0 0 1 6.36 6.36l-2.82 2.82M7.14 10.5l-2.82 2.82a4.5 4.5 0 0 0 6.36 6.36l2.82-2.82" />
);
export const MoonIcon = drawn("moon", <path d="M10.14 2.64a9 9 0 0 0 11.23 11.23 9 9 0 1 1-11.23-11.23z" />);
export const UserIcon = drawn("user",
  <>
    <circle cx="12" cy="9" r="6" />
    <path d="M3 20.25c1.82-3.14 5.11-5.25 9-5.25s7.18 2.11 9 5.25" />
  </>
);
export const UsersIcon = drawn("users",
  <>
    <circle cx="7.88" cy="10.13" r="4.88" />
    <path d="M.96 18.75a8.25 8.25 0 0 1 13.83 0M16.13 15a8.24 8.24 0 0 1 6.91 3.75M14.32 5.6A4.88 4.88 0 1 1 16.13 15" />
  </>
);

// Lucide, at the shared stroke.
export const AlignLeftIcon = lucide("align-left", AlignLeft);
export const ArrowDownIcon = lucide("arrow-down", ArrowDown);
export const ArrowLeftIcon = lucide("arrow-left", ArrowLeft);
export const ArrowRightIcon = lucide("arrow-right", ArrowRight);
export const ArrowUpIcon = lucide("arrow-up", ArrowUp);
export const ArrowUpRightIcon = lucide("arrow-up-right", ArrowUpRight);
export const AtSignIcon = lucide("at-sign", AtSign);
export const BlocksIcon = lucide("blocks", Blocks);
export const BoldIcon = lucide("bold", Bold);
export const BrainIcon = lucide("brain", Brain);
export const BuildingIcon = lucide("building", Building2);
export const CableIcon = lucide("cable", Cable);
export const CalendarIcon = lucide("calendar", Calendar);
export const CarIcon = lucide("car", Car);
export const ChartColumnIcon = lucide("chart-column", ChartColumn);
export const CheckIcon = lucide("check", Check);
export const ChevronDownIcon = lucide("chevron-down", ChevronDown);
export const ChevronLeftIcon = lucide("chevron-left", ChevronLeft);
export const ChevronRightIcon = lucide("chevron-right", ChevronRight);
export const ChevronUpIcon = lucide("chevron-up", ChevronUp);
export const CircleAlertIcon = lucide("circle-alert", CircleAlert);
export const CircleCheckIcon = lucide("circle-check", CircleCheck);
export const CircleIcon = lucide("circle", Circle);
export const CircleXIcon = lucide("circle-x", CircleX);
export const ClipboardCheckIcon = lucide("clipboard-check", ClipboardCheck);
export const ClockIcon = lucide("clock", Clock);
export const CoinsIcon = lucide("coins", Coins);
export const CompassIcon = lucide("compass", Compass);
export const ContrastIcon = lucide("contrast", Contrast);
export const CopyIcon = lucide("copy", Copy);
export const CornerDownRightIcon = lucide("corner-down-right", CornerDownRight);
export const CpuIcon = lucide("cpu", Cpu);
export const CreditCardIcon = lucide("credit-card", CreditCard);
export const DollarSignIcon = lucide("dollar-sign", DollarSign);
export const DownloadIcon = lucide("download", Download);
export const EllipsisIcon = lucide("ellipsis", Ellipsis);
export const EllipsisVerticalIcon = lucide("ellipsis-vertical", EllipsisVertical);
export const EyeIcon = lucide("eye", Eye);
export const EyeOffIcon = lucide("eye-off", EyeOff);
export const FileCodeIcon = lucide("file-code", FileCode);
export const FileIcon = lucide("file", File);
export const FileImageIcon = lucide("file-image", FileImage);
export const FileTextIcon = lucide("file-text", FileText);
export const FileUpIcon = lucide("file-up", FileUp);
export const FilterIcon = lucide("filter", ListFilter);
export const FolderIcon = lucide("folder", Folder);
export const FolderOpenIcon = lucide("folder-open", FolderOpen);
export const FolderUpIcon = lucide("folder-up", FolderUp);
export const GaugeIcon = lucide("gauge", Gauge);
export const GiftIcon = lucide("gift", Gift);
export const GlobeIcon = lucide("globe", Globe);
export const HashIcon = lucide("hash", Hash);
export const HeartIcon = lucide("heart", Heart);
export const HelpIcon = lucide("help", CircleHelp);
export const HistoryIcon = lucide("history", History);
export const HouseIcon = lucide("house", House);
export const ImageIcon = lucide("image", Image);
export const InfoIcon = lucide("info", Info);
export const ItalicIcon = lucide("italic", Italic);
export const KeyIcon = lucide("key", KeyRound);
export const LoaderIcon = lucide("loader", LoaderCircle);
export const LockIcon = lucide("lock", Lock);
export const MailIcon = lucide("mail", Mail);
export const MapPinIcon = lucide("map-pin", MapPin);
export const MenuIcon = lucide("menu", Menu);
export const MicIcon = lucide("mic", Mic);
export const MinusIcon = lucide("minus", Minus);
export const PackageIcon = lucide("package", Package);
export const PauseIcon = lucide("pause", Pause);
export const PencilIcon = lucide("pencil", Pencil);
export const ArchiveIcon = lucide("archive", Archive);
export const ArchiveRestoreIcon = lucide("archive-restore", ArchiveRestore);
export const PhoneIcon = lucide("phone", Phone);
export const PlaneIcon = lucide("plane", Plane);
export const PlayIcon = lucide("play", Play);
export const PlusIcon = lucide("plus", Plus);
export const PointerIcon = lucide("pointer", MousePointer2);
export const RefreshIcon = lucide("refresh", RefreshCw);
export const ReloadIcon = lucide("reload", RotateCw);
export const ResetIcon = lucide("reset", RotateCcw);
export const ScrollTextIcon = lucide("scroll-text", ScrollText);
export const SearchIcon = lucide("search", Search);
export const FlaskIcon = lucide("flask-conical", FlaskConical);
export const SendIcon = lucide("send", Send);
export const SettingsIcon = lucide("settings", Settings);
export const ShieldCheckIcon = lucide("shield-check", ShieldCheck);
export const ShieldIcon = lucide("shield", Shield);
export const SigmaIcon = lucide("sigma", Sigma);
export const SlidersIcon = lucide("sliders", Settings2);
export const SparklesIcon = lucide("sparkles", Sparkles);
export const StarIcon = lucide("star", Star);
export const StopIcon = lucide("stop", Square);
export const SunIcon = lucide("sun", Sun);
export const TagIcon = lucide("tag", Tag);
export const TargetIcon = lucide("target", Target);
export const ThumbsDownIcon = lucide("thumbs-down", ThumbsDown);
export const ThumbsUpIcon = lucide("thumbs-up", ThumbsUp);
export const TrainIcon = lucide("train", TrainFront);
export const TrendingDownIcon = lucide("trending-down", TrendingDown);
export const TrendingUpIcon = lucide("trending-up", TrendingUp);
export const TriangleAlertIcon = lucide("triangle-alert", TriangleAlert);
export const UndoIcon = lucide("undo", Undo2);
export const UnplugIcon = lucide("unplug", Unplug);
export const UploadIcon = lucide("upload", Upload);
export const UserPlusIcon = lucide("user-plus", UserPlus);
export const UtensilsIcon = lucide("utensils", UtensilsCrossed);
export const VolumeIcon = lucide("volume", Volume2);
export const WebhookIcon = lucide("webhook", Webhook);
export const WifiIcon = lucide("wifi", Wifi);
export const WorkflowIcon = lucide("workflow", Workflow);
export const WrenchIcon = lucide("wrench", Wrench);
export const XIcon = lucide("x", X);
export const ZapIcon = lucide("zap", Zap);
