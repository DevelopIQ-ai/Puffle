const FAVICONS = {
  preview: "/favicon.preview.ico",
  development: "/favicon.development.ico"
} as const;

type FaviconRewrites = [] | {
  beforeFiles: Array<{ source: string; destination: string }>;
};

type FaviconEnvironment = {
  VERCEL_ENV?: string;
  NODE_ENV?: string;
};

/** Keeps the browser's stable favicon URL while making non-production tabs obvious. */
export function faviconRewrites(env: FaviconEnvironment): FaviconRewrites {
  const environment = env.VERCEL_ENV ?? env.NODE_ENV;
  const favicon = FAVICONS[environment as keyof typeof FAVICONS];

  if (favicon === undefined) return [];

  return {
    beforeFiles: [{ source: "/favicon.ico", destination: favicon }]
  };
}
