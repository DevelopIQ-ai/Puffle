import { PublicLink as Link } from "@/components/public-link";

export default function DocsNotFound() {
  return (
    <div className="docs-not-found" id="docs-content">
      <span className="docs-eyebrow">404</span>
      <h1>That guide isn’t here.</h1>
      <p>
        The link may have changed. Browse the documentation or search for what
        you need.
      </p>
      <Link className="docs-primary-button" href="/docs">
        Back to documentation
      </Link>
    </div>
  );
}
