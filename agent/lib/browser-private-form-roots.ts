export interface LoginFormRoot {
  documentId: string;
  path: { kind: "shadow" | "frame"; index: number; id: string; documentId: string }[];
}

/** DOM identities are locator hints, not authority. Only sealed forms can select one for credential entry. */
export const PRIVATE_FORM_ROOTS_SOURCE = String.raw`
const identityKey = Symbol.for('puffle.private-form-identities.v1');
if (!window[identityKey]) Object.defineProperty(window, identityKey, { value: new WeakMap() });
const identities = window[identityKey];
const identity = node => {
  if (!identities.has(node)) identities.set(node, crypto.randomUUID());
  return identities.get(node);
};
const rootDocument = root => root.ownerDocument || root;
const documentIdentity = doc => identity(doc) + ':' + identity(doc.documentElement);
const frameDocument = element => {
  try {
    const doc = element.contentDocument;
    return doc && doc.defaultView && doc.location.origin === location.origin && doc.documentElement ? doc : null;
  } catch { return null; }
};
const rootScope = path => ({ documentId: documentIdentity(document), path });
const resolveRoot = scope => {
  if (!scope || scope.documentId !== documentIdentity(document) || !Array.isArray(scope.path) || scope.path.length > 8) return null;
  let root = document;
  for (const step of scope.path) {
    const elements = root.querySelectorAll('*');
    if (elements.length > 20000) return null;
    const element = elements[step.index];
    if (!element || !visible(element) || identity(element) !== step.id) return null;
    root = step.kind === 'shadow' ? element.shadowRoot
      : step.kind === 'frame' && element.matches('iframe,frame') ? frameDocument(element) : null;
    if (!root || documentIdentity(rootDocument(root)) !== step.documentId) return null;
  }
  return root;
};
// Only a runtime-acknowledged submission may renew a document for a different next step.
const continuedRootScope = scope => {
  if (!scope || !Array.isArray(scope.path) || scope.path.length > 8
    || scope.path.length && scope.documentId !== documentIdentity(document)) return null;
  let root = document;
  const path = [];
  for (const step of scope.path) {
    const elements = root.querySelectorAll('*');
    if (elements.length > 20000) return null;
    const element = elements[step.index];
    if (!element || !visible(element) || identity(element) !== step.id) return null;
    root = step.kind === 'shadow' ? element.shadowRoot
      : step.kind === 'frame' && element.matches('iframe,frame') ? frameDocument(element) : null;
    if (!root) return null;
    path.push({ ...step, documentId: documentIdentity(rootDocument(root)) });
  }
  return rootScope(path);
};
const formRoots = () => {
  const roots = [{ root: document, path: [] }];
  let count = 0;
  for (let cursor = 0; cursor < roots.length; cursor++) {
    const { root, path } = roots[cursor];
    const elements = root.querySelectorAll('*');
    count += elements.length;
    if (count > 20000) return null;
    for (const [index, element] of elements.entries()) {
      if (!visible(element)) continue;
      const kind = element.shadowRoot ? 'shadow' : element.matches('iframe,frame') ? 'frame' : null;
      if (!kind) continue;
      const child = kind === 'shadow' ? element.shadowRoot : frameDocument(element);
      if (!child) continue;
      if (path.length >= 8 || roots.length >= 32) return null;
        roots.push({ root: child, path: [...path, { kind, index, id: identity(element), documentId: documentIdentity(rootDocument(child)) }] });
    }
  }
  return roots;
};`;
