import {
  BuildingIcon,
  CalendarIcon,
  CarIcon,
  ChartColumnIcon,
  CheckIcon,
  ClockIcon,
  CodeIcon,
  CoinsIcon,
  DollarSignIcon,
  FileTextIcon,
  GlobeIcon,
  HeartIcon,
  HouseIcon,
  InfoIcon,
  LinkIcon,
  MailIcon,
  MapPinIcon,
  PackageIcon,
  PhoneIcon,
  PlaneIcon,
  PlayIcon,
  ShieldIcon,
  SparklesIcon,
  StarIcon,
  SunIcon,
  TagIcon,
  TrainIcon,
  TrendingDownIcon,
  TrendingUpIcon,
  TriangleAlertIcon,
  UserIcon,
  UsersIcon,
  UtensilsIcon,
  WifiIcon,
  ZapIcon,
  type IconComponent
} from "@/components/ui/icons";
import { z } from "zod";

/** The icon names a reply may use. */
const icons = {
  alert: TriangleAlertIcon,
  building: BuildingIcon,
  calendar: CalendarIcon,
  car: CarIcon,
  chart: ChartColumnIcon,
  check: CheckIcon,
  clock: ClockIcon,
  code: CodeIcon,
  currency: CoinsIcon,
  dollar: DollarSignIcon,
  file: FileTextIcon,
  food: UtensilsIcon,
  globe: GlobeIcon,
  heart: HeartIcon,
  home: HouseIcon,
  info: InfoIcon,
  link: LinkIcon,
  mail: MailIcon,
  package: PackageIcon,
  phone: PhoneIcon,
  pin: MapPinIcon,
  plane: PlaneIcon,
  play: PlayIcon,
  shield: ShieldIcon,
  sparkles: SparklesIcon,
  star: StarIcon,
  sun: SunIcon,
  tag: TagIcon,
  train: TrainIcon,
  "trending-down": TrendingDownIcon,
  "trending-up": TrendingUpIcon,
  user: UserIcon,
  users: UsersIcon,
  wifi: WifiIcon,
  zap: ZapIcon,
} satisfies Record<string, IconComponent>;

type OpenUiIconName = keyof typeof icons;

export const iconName = z.enum(Object.keys(icons) as [OpenUiIconName, ...OpenUiIconName[]]);

/** Draws an allowlisted icon by name, else nothing. */
export function OpenUiIcon({ name, className }: { name: string | undefined; className?: string }) {
  const Icon = name !== undefined && Object.hasOwn(icons, name) ? icons[name as OpenUiIconName] : undefined;
  return Icon === undefined ? null : <Icon aria-hidden="true" className={className} />;
}
