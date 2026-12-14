/** Only the public documentation subtree; never a product or API route. */
export function isPublicDocsPath(pathname: string): boolean {
  return pathname === "/docs" || pathname.startsWith("/docs/");
}

/** Public reading pages bypass account services without exposing product routes. */
export function isPublicContentPath(pathname: string): boolean {
  return (
    isPublicDocsPath(pathname) ||
    /^\/refer\/[a-f0-9]{32}$/.test(pathname) ||
    /^\/openapi\/google\/(gmail|drive|calendar)\.json$/u.test(pathname)
  );
}
