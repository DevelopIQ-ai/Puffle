import { PublicLink as Link } from "@/components/public-link";
import {
  ArrowRightIcon,
  ArrowUpRightIcon,
  BookIcon,
  CableIcon,
  ChatIcon,
  CheckIcon,
  CompassIcon,
  FolderOpenIcon,
  PlayIcon,
  PluginIcon,
  ShieldCheckIcon,
  SlidersIcon,
  SparklesIcon,
  WorkflowIcon,
  ZapIcon,
} from "@/components/ui/icons";
import { DocsSearchButton } from "./shell";

const journeys = [
  {
    title: "Connect your tools",
    text: "Bring your apps into the conversation. Keep control of what Puffle can do.",
    href: "/docs/plugins",
    icon: PluginIcon,
    color: "blue",
    links: "Plugins · Accounts · Permissions",
  },
  {
    title: "Put recurring work on repeat",
    text: "Turn the tasks you do every week into agents that keep running.",
    href: "/docs/agents",
    icon: WorkflowIcon,
    color: "orange",
    links: "Schedules · Triggers · Run history",
  },
  {
    title: "Build shared understanding",
    text: "Give your work a home with company knowledge and files.",
    href: "/docs/memory",
    icon: BookIcon,
    color: "purple",
    links: "Memory · Drives",
  },
  {
    title: "Make Puffle your own",
    text: "Set your team's instructions, connect your model, and manage your workspace.",
    href: "/docs/workspaces",
    icon: SlidersIcon,
    color: "green",
    links: "Members · Instructions · Models",
  },
];

export function DocsHome() {
  return (
    <div className="docs-home" id="docs-content" tabIndex={-1}>
      <section className="docs-home-intro">
        <div className="docs-eyebrow">
          <CompassIcon size={14} /> THE PUFFLE GUIDE
        </div>
        <h1>
          A little guidance.
          <br />
          <span>A lot more possible.</span>
        </h1>
        <p>
          From your first conversation to the work that runs itself.
          <br className="docs-desktop-break" /> Learn how to get more done with
          Puffle.
        </p>
        <DocsSearchButton large />
      </section>
      <Link href="/docs/quickstart" className="docs-quickstart-card">
        <div className="docs-quickstart-copy">
          <span className="docs-eyebrow">
            <SparklesIcon size={13} /> START HERE
          </span>
          <h2>Your first task, from start to done.</h2>
          <p>
            Meet your workspace, give Puffle something to do,
            <br className="docs-desktop-break" /> and make the result your own.
          </p>
          <span className="docs-quickstart-cta">
            Follow the quickstart <ArrowRightIcon size={15} />
          </span>
        </div>
        <div className="docs-quickstart-steps" aria-hidden="true">
          <div>
            <span>
              <ChatIcon size={15} />
            </span>
            Give it a task
            <CheckIcon size={13} />
          </div>
          <div>
            <span>
              <ZapIcon size={15} />
            </span>
            Watch it take shape
            <CheckIcon size={13} />
          </div>
          <div>
            <span>
              <CheckIcon size={15} />
            </span>
            Make it yours
            <ArrowUpRightIcon size={13} />
          </div>
        </div>
      </Link>
      <section className="docs-home-section">
        <div className="docs-section-heading">
          <h2>What would you like to do?</h2>
          <span>Find your next step</span>
        </div>
        <div className="docs-journey-grid">
          {journeys.map(({ title, text, href, icon: Icon, color, links }) => (
            <Link className="docs-journey" href={href} key={href}>
              <div className={`docs-topic-icon docs-color-${color}`}>
                <Icon size={20} />
              </div>
              <ArrowUpRightIcon className="docs-card-arrow" size={17} />
              <h3>{title}</h3>
              <p>{text}</p>
              <span className="docs-card-topics">{links}</span>
            </Link>
          ))}
        </div>
      </section>
      <section className="docs-home-section">
        <div className="docs-section-heading">
          <h2>A few good places to start</h2>
        </div>
        <div className="docs-guide-list">
          {[
            {
              title: "How Puffle works",
              text: "Chat, tools, and memory, connected.",
              href: "/docs/how-puffle-works",
              icon: PlayIcon,
            },
            {
              title: "Choose who can use a connection",
              text: "Personal accounts and shared workspace access.",
              href: "/docs/plugins/permissions",
              icon: ShieldCheckIcon,
            },
            {
              title: "Connect Vercel",
              text: "Bring your projects and deployments into chat.",
              href: "/docs/plugins/vercel",
              icon: CableIcon,
            },
            {
              title: "Work with your files",
              text: "Know what stays private and what your team shares.",
              href: "/docs/drives",
              icon: FolderOpenIcon,
            },
          ].map(({ title, text, href, icon: Icon }) => (
            <Link href={href} key={href}>
              <Icon size={18} />
              <div>
                <h3>{title}</h3>
                <p>{text}</p>
              </div>
              <ArrowRightIcon size={16} />
            </Link>
          ))}
        </div>
      </section>
      <div className="docs-home-help">
        <div>
          <h2>A question, a snag, or something unexpected?</h2>
          <p>We’ll help you find your way.</p>
        </div>
        <Link href="/docs/troubleshooting">
          Get help <ArrowRightIcon size={15} />
        </Link>
      </div>
    </div>
  );
}
