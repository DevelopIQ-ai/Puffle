export type ProductSearchParams = Record<string, string | string[] | undefined>;

export function productReturnUrl(path: string, searchParams: ProductSearchParams): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(searchParams)) {
    if (Array.isArray(value)) {
      for (const item of value) query.append(key, item);
    } else if (value !== undefined) {
      query.set(key, value);
    }
  }
  const suffix = query.toString();
  return suffix === "" ? path : `${path}?${suffix}`;
}
