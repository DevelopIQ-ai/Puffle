import type { Metadata } from "next";
import { PublicLink as Link } from "@/components/public-link";
import { notFound } from "next/navigation";
import { ArrowLeftIcon, ArrowRightIcon, ChevronRightIcon } from "@/components/ui/icons";
import { getDoc, publicDocs } from "@/lib/docs/source";
import { DocsHome } from "@/components/docs/home";
import { mdxComponents } from "@/components/docs/mdx";
import { ArticleToc } from "@/components/docs/article-toc";

type Props = { params: Promise<{ slug?: string[] }> };

export function generateStaticParams() {
  return publicDocs().map((page) => ({ slug: page.slugs }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const page = getDoc((await params).slug);
  if (!page) return {};
  return {
    title: page.slugs.length
      ? page.data.title
      : { absolute: "Documentation | Puffle" },
    description: page.data.description,
    alternates: { canonical: `https://puffle.ai${page.url}` },
    openGraph: {
      title: `${page.data.title} | Puffle Docs`,
      description: page.data.description,
      url: `https://puffle.ai${page.url}`,
      type: "website",
    },
  };
}

export default async function DocsPage({ params }: Props) {
  const page = getDoc((await params).slug);
  if (!page) notFound();
  if (!page.slugs.length) return <DocsHome />;
  const Content = page.data.body;
  const siblings = publicDocs().filter(
    (candidate) => candidate.data.group === page.data.group,
  );
  const index = siblings.findIndex((candidate) => candidate.url === page.url);
  const previous = siblings[index - 1];
  const next = siblings[index + 1];
  return (
    <div className="docs-article-layout">
      <article className="docs-article" id="docs-content" tabIndex={-1}>
        <nav className="docs-breadcrumb" aria-label="Breadcrumb">
          <Link href="/docs">Docs</Link>
          <ChevronRightIcon size={12} />
          <span>{page.data.group}</span>
        </nav>
        <header className="docs-article-header">
          <h1>{page.data.title}</h1>
          <p>{page.data.description}</p>
        </header>
        <ArticleToc items={page.data.toc} mobile />
        <div className="docs-prose">
          <Content components={mdxComponents} />
        </div>
        <div className="docs-article-help">
          <span>Need a hand with this?</span>
          <Link href="/docs/support">
            Contact support <ArrowRightIcon size={14} />
          </Link>
        </div>
        <nav className="docs-pagination" aria-label="More in this section">
          {previous ? (
            <Link href={previous.url}>
              <span>
                <ArrowLeftIcon size={14} /> Previous
              </span>
              <strong>{previous.data.title}</strong>
            </Link>
          ) : (
            <span />
          )}
          {next && (
            <Link href={next.url}>
              <span>
                Next <ArrowRightIcon size={14} />
              </span>
              <strong>{next.data.title}</strong>
            </Link>
          )}
        </nav>
      </article>
      <ArticleToc items={page.data.toc} />
    </div>
  );
}
