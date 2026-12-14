import type { BrowserOidcBinding } from "./browser-login-oidc.ts";
import { LOGIN_CREDENTIAL_FIELDS_SOURCE } from "./browser-private-fields.ts";
import { PRIVATE_FORM_ROOTS_SOURCE, type LoginFormRoot } from "./browser-private-form-roots.ts";

/**
 * Trusted, bounded website-form handling. Never return input values. The only
 * page text that leaves is a form's own field labels, placeholders, options and
 * button text, so the private card can show exactly what the website asks for.
 * It goes to the card owner in the sealed form, never to the model or telemetry.
 */
export type LoginFormStep = "email" | "email_password" | "password" | "code" | "fields" | "browser";
/** One field as the website shows it. `role` only routes a value on the server. */
export interface LoginField {
  label: string;
  type: string;
  required: boolean;
  placeholder?: string;
  maxLength?: number;
  /** The page's own rules for a value, checked by the card as the page checks them. */
  minLength?: number;
  pattern?: string;
  min?: string;
  max?: string;
  step?: string;
  autocomplete?: string;
  options?: { value: string; label: string }[];
  /** The option the page's dropdown shows now. */
  selected?: string;
  /** Whether the page's checkbox is ticked now. */
  checked?: boolean;
  /** The page's box already holds a value, such as one entered on an earlier step. Never the value itself. */
  filled?: true;
  /** A required dropdown whose empty choice, such as "None", is one the page accepts. */
  emptyAllowed?: true;
  /** account names the account by its own kind; identifier only by sitting before the password, so it names it on a first step only. */
  role?: "email" | "password" | "code" | "account" | "identifier" | "captcha";
}
/** Booleans and counts about the page. Never an input value or any page text. */
export interface LoginFormObservation {
  candidateCount?: number;
  path?: string;
  submitDisabled?: boolean;
  inputFilled?: boolean;
  inputFocused?: boolean;
  alertVisible?: boolean;
}
export interface LoginFormSelection {
  formSelector: string;
  submitSelector: string;
}
export interface LoginForm {
  root?: LoginFormRoot;
  /** Server-only saved-login eligibility and opaque identities of unchanged public answers. */
  savedLogin?: { account: number; password: number; publicAnswers: (string | null)[] };
  selection?: LoginFormSelection;
  oidc?: BrowserOidcBinding;
  step: LoginFormStep;
  accountType?: "email" | "text";
  origin: string;
  shape: string;
  invalid: boolean;
  /** The form's fields in page order, when every one has a label on the page. */
  fields?: LoginField[];
  /** The text of the form's own submit control. */
  submitLabel?: string;
  /** The browser checks no value on this form, because it or its button turns checks off, or it is not a form element. */
  noValidate?: true;
  /** Diagnostics only. The server removes it before the form is sealed. */
  observed?: LoginFormObservation;
}
/** `fields` answers a `fields` step, one value per field in order: text, or checked for a checkbox. */
/** In `fields`, null keeps the value a box the page already filled holds. */
export interface LoginCredential { email?: string; password?: string; passcode?: string; fields?: (string | boolean | null)[] }

export function savedLoginFields(form: LoginForm): NonNullable<LoginForm["savedLogin"]> | undefined {
  const saved = form.savedLogin, fields = form.fields;
  if (form.step !== "fields" || !saved || !fields || !Number.isInteger(saved.account) || !Number.isInteger(saved.password)
    || saved.account === saved.password || fields[saved.account]?.role !== "account"
    || fields[saved.password]?.type !== "password" || fields[saved.password]?.autocomplete === "new-password"
    || !Array.isArray(saved.publicAnswers) || saved.publicAnswers.length !== fields.length
    || fields.some((field, index) => index === saved.account || index === saved.password ? saved.publicAnswers[index] !== null
      : typeof saved.publicAnswers[index] !== "string" || saved.publicAnswers[index]!.length > 64
        || field.type === "password" || field.role !== undefined || field.autocomplete === "one-time-code")) return undefined;
  return saved;
}

const SIGN_UP_WORDS = String.raw`sign[\s-]*up|register|registration|create\s+(?:an?\s+)?account`;
const BLOCKED_WORDS = String.raw`delete|remove|reset|change|forgot|recover(?:y)?|newsletter|subscribe|search|check[\s-]*out|shipping|billing|purchase|payment|pay|authori[sz]e|grant|consent|account[\s-]+(?:security|settings)|security\s+(?:settings|verification)|secure\s+your\s+account`;

// Runs only in the selected website page, outside the model's Browser DSL.
const formSource = String.raw`
const visible = element => {
  for (let node = element; node && node.nodeType === 1;) {
    if (node.hasAttribute('hidden') || node.hasAttribute('inert') || (node.getAttribute('aria-hidden') || '').trim().toLowerCase() === 'true') return false;
    const style = node.ownerDocument.defaultView.getComputedStyle(node);
    if (style.display === 'none' || ['hidden','collapse'].includes(style.visibility) || style.opacity === '0' || style.getPropertyValue('content-visibility') === 'hidden') return false;
    node = node.parentElement || node.getRootNode().host || node.ownerDocument.defaultView.frameElement;
  }
  return !!element;
};
${PRIVATE_FORM_ROOTS_SOURCE}
const answersKey = Symbol.for('puffle.private-form-public-answers.v1');
if (!window[answersKey]) Object.defineProperty(window, answersKey, { value: new WeakMap() });
const publicAnswerIdentity = control => {
  const value = control.type === 'checkbox' ? control.checked : control.value;
  const previous = window[answersKey].get(control);
  if (!previous || previous.value !== value) window[answersKey].set(control, { value, id: crypto.randomUUID() });
  return window[answersKey].get(control).id;
};
const signIn = /\b(?:sign[\s-]*in|log[\s-]*in|login)\b/i;
const signUp = /\b(?:${SIGN_UP_WORDS})\b/i;
const blocked = /\b(?:${BLOCKED_WORDS})\b/i;
const excluded = /\b(?:${SIGN_UP_WORDS}|${BLOCKED_WORDS})\b/i;
// A checkbox or radio label is a preference, such as "Use login email" on a signed-in form, never a sign-in prompt.
const optionLabel = node => node.tagName === 'LABEL'
  && ['checkbox','radio'].includes((node.control || (node.htmlFor && node.ownerDocument.getElementById(node.htmlFor)) || node.querySelector('input'))?.type);
const scopedText = (root, includeControls = false) => {
  let text = '', nodes = 0, bounded = true;
  const visit = node => {
    if (++nodes > 120 || text.length > 1200) { bounded = false; return; }
    if (node.nodeType === 3) { text += node.nodeValue.slice(0, 1201 - text.length) + ' '; return; }
    if (node.nodeType !== 1 || !visible(node) || optionLabel(node)
      || node.matches('input,textarea,select,nav,[role="navigation"],script,style,template')
      || (!includeControls && node.matches('button,a,[role="button"]'))) return;
    for (const child of node.childNodes) { if (!bounded) break; visit(child); }
  };
  visit(root);
  return { text: text.replace(/\s+/g, ' ').trim(), bounded: bounded && text.length <= 1200 };
};
const label = control => {
  const content = scopedText(control, true);
  return (control.getAttribute('aria-label') || (content.bounded ? content.text : '')
    || (['submit','button'].includes(control.type) ? control.value : '') || '').replace(/\s+/g, ' ').trim();
};
const signInSubmit = control => {
  const text = label(control);
  if (/resend|(?:edit|change)\s+(?:your\s+)?email|sign[\s-]*up|register|create\s+(?:an?\s+)?account|forgot|reset|(?:sign[\s-]*in|log[\s-]*in|continue)\s+with\b(?!\s+(?:e-?mail|phone|password|(?:a\s+)?(?:one[\s-]*time\s+)?code)\b)/i.test(text)) return false;
  return /^(?:continue|next|verify|sign[\s-]*in|log[\s-]*in|login)(?:\s|$)/i.test(text)
    || /^(?:request|send|get)(?:\s+(?:me|a|an|the|your))*\s+(?:otp|(?:(?:one[\s-]*time|verification|login|email)\s+)?code|one[\s-]*time\s+(?:password|passcode))$/i.test(text);
};
const scopedLoginText = root => {
  const content = scopedText(root);
  if (!content.bounded || !excluded.test(content.text)) return content;
  const headings = [...root.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"],legend,strong')].filter(visible);
  const controls = [...root.querySelectorAll('button,input[type="submit"],input[type="button"],[role="button"]')].filter(visible);
  if (headings.length > 120 || controls.length > 120) return content;
  const headingText = headings.map(heading => scopedText(heading, true));
  if (headingText.some(value => !value.bounded)) return content;
  const purpose = headingText.map(value => value.text).join(' ');
  if (excluded.test(purpose) || (!signIn.test(purpose) && !controls.some(control => signInSubmit(control) && signIn.test(label(control))))) return content;
  return { ...content, text: content.text.replace(/\b(?:forgot\s+(?:your\s+)?password\??|sign[\s-]*up\s+for\s+(?:an?\s+)?account)\b\??/gi, ' ') };
};
${LOGIN_CREDENTIAL_FIELDS_SOURCE}
const emailField = input => input.type !== 'tel' && (input.type === 'email' || ['username','email'].includes(input.autocomplete)
  || /^(?:email|username|login|identifier)$/i.test(input.name || input.id));
const recognizableField = input => passwordField(input) || codeField(input) || emailField(input);
const formOwner = element => 'form' in element ? element.form : element.closest('form');
const owningForm = (form, submit) => form.tagName === 'FORM' ? form
  : submit && formOwner(submit) || form.closest('form');
const destinations = (form, submit) => {
  const native = owningForm(form, submit);
  try {
    const owner = form.ownerDocument;
    const action = new URL(native && native.getAttribute('action') || owner.location.href, owner.baseURI);
    const override = submit.getAttribute('formaction');
    const destination = new URL(override === null ? action.href : override || owner.location.href, submit.ownerDocument.baseURI);
    return action.origin === location.origin && destination.origin === location.origin ? { action, destination } : null;
  } catch { return null; }
};
// The page's own address names its purpose on many sites (/login, /users/sign_in, /signup) when its text does not.
const pathWords = (doc = document) => doc.location.pathname.replace(/[_/.-]+/g, ' ');
const signUpSubmit = /^(?:${SIGN_UP_WORDS}|join|get\s+started)(?:\s|$)/i;
const captchaWords = /captcha/i;
// A dropdown option the card offers and the page receives: one the person could pick on the page itself.
const pickable = option => !option.disabled && !option.hidden && !(option.parentElement?.tagName === 'OPTGROUP' && option.parentElement.disabled);
const clean = (value, limit) => (value || '').replace(/\s+/g, ' ').trim().slice(0, limit);
// The text a person reads in an element, without the value of any control inside it.
const readText = root => {
  let text = '';
  const walk = node => {
    if (text.length > 400) return;
    if (node.nodeType === 3) { text += node.nodeValue + ' '; return; }
    if (node.nodeType !== 1 || node.matches('input,select,textarea,script,style,template') || !visible(node)) return;
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return clean(text, 200);
};
// A field's name exactly as the page shows it. A field the page does not name is never given a guessed one.
const fieldLabel = control => {
  for (const node of control.labels || []) { const text = readText(node); if (text) return text; }
  const labelled = (control.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean)
    .map(id => control.getRootNode().getElementById(id)).filter(Boolean).map(readText).join(' ');
  return clean(labelled, 200) || clean(control.getAttribute('aria-label'), 200) || clean(control.getAttribute('placeholder'), 200)
    || clean(control.getAttribute('title'), 200);
};
const captchaControl = control => control.tagName === 'INPUT'
  && captchaWords.test([control.name, control.id, control.getAttribute('placeholder'), control.getAttribute('aria-label'), fieldLabel(control)].join(' '));
const captchaImage = control => {
  for (let node = control.parentElement, depth = 0; node && node !== control.ownerDocument.body && depth < 3; node = node.parentElement, depth++) {
    const image = [...node.querySelectorAll('img,canvas')].find(element => visible(element)
      && captchaWords.test([element.getAttribute('src'), element.getAttribute('alt'), element.id, element.getAttribute('class')].join(' ')));
    if (image) return image;
  }
  return null;
};
// The browser checks a form's value rules only when the form and its button leave them on, so the card does the same.
const checksValues = (form, submit) => {
  const nativeForm = owningForm(form, submit);
  return !!nativeForm && !nativeForm.noValidate && !submit.formNoValidate;
};
// A page element shown in the card is read from its own pixels, never cut from a screenshot of the person's
// live tab: a clipped capture makes the browser resize the page, and the chat's Browser view flashes with it.
// Only an image the page itself can read leaves; one from another site the browser keeps private returns null.
const elementImage = element => {
  try {
    const width = element.tagName === 'IMG' ? element.naturalWidth : element.width;
    const height = element.tagName === 'IMG' ? element.naturalHeight : element.height;
    if (element.tagName === 'IMG' && !element.complete) return null;
    if (!width || !height || width > 1200 || height > 600) return null;
    const canvas = element.ownerDocument.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').drawImage(element, 0, 0);
    const data = canvas.toDataURL('image/png');
    return typeof data === 'string' && data.startsWith('data:image/png;base64,') ? data : null;
  } catch { return null; }
};
const describeField = (control, role, rules) => {
  const text = fieldLabel(control);
  if (!text) return null;
  // required is a browser check too, so a form that turns checks off carries none.
  const field = { label: text, type: control.tagName === 'SELECT' ? 'select' : control.type, required: !!rules && !!control.required };
  const placeholder = clean(control.getAttribute('placeholder'), 200);
  if (placeholder && placeholder !== text) field.placeholder = placeholder;
  if (control.maxLength > 0) field.maxLength = control.maxLength;
  if (rules && control.minLength > 0) field.minLength = control.minLength;
  if (rules) for (const rule of ['pattern', 'min', 'max', 'step']) if (control.getAttribute(rule)) field[rule] = control.getAttribute(rule);
  if (control.getAttribute('autocomplete')) field.autocomplete = clean(control.getAttribute('autocomplete'), 60);
  if (control.type === 'checkbox') field.checked = control.checked;
  else if (control.tagName === 'INPUT' && control.value !== '') field.filled = true;
  if (control.tagName === 'SELECT') {
    if (control.multiple) return null;
    const options = [...control.options].filter(pickable)
      .map(option => ({ value: option.value, label: clean(option.textContent, 80) }));
    if (!options.length || options.length > 250 || options.some(option => !option.label || option.value.length > 200)) return null;
    field.options = options;
    // The card starts on what the page shows. An option nobody can pick that the page selects by default, or puts
    // first, is the page's prompt. Neither depends on what is chosen now.
    const prompt = [...control.options].find((option, index) => (option.disabled || option.hidden) && (option.defaultSelected || index === 0));
    if (prompt && !field.placeholder) field.placeholder = clean(prompt.textContent, 200);
    if (control.selectedIndex >= 0) field.selected = control.options[control.selectedIndex].value;
    // A required dropdown refuses only its placeholder, the first option with an empty value. An enabled empty
    // choice further down, such as "None", is a real answer the page accepts.
    const empty = [...control.options].find(option => pickable(option) && option.value === '');
    if (field.required && empty && !(empty.index === 0 && empty.parentElement === control)) field.emptyAllowed = true;
  }
  if (role) field.role = role;
  return field;
};
const hash = value => {
  let result = 5381;
  for (let index = 0; index < value.length; index++) result = ((result << 5) + result + value.charCodeAt(index)) | 0;
  return (result >>> 0).toString(36);
};
const invalidIn = (form, fields) => fields.some(input => input.getAttribute('aria-invalid') === 'true')
  || [...form.querySelectorAll('[role="alert"]')].some(element => visible(element) && element.textContent.trim())
  // Some identity providers render their rejection above the form without
  // role=alert or aria-invalid. Return only a boolean, never website text.
  || [...(form.parentElement || form).querySelectorAll('p,span,div')].some(element => {
    if (!visible(element) || element.children.length) return false;
    const text = element.textContent.trim();
    return text.length <= 200 && /^(?:(?:invalid|incorrect|wrong)\s+(?:username|email|password|credentials|verification code)|(?:your\s+)?(?:username|email|password|verification code)(?:\s+(?:and\/or|or|and)\s+(?:username|email|password))?\s+(?:is|are)\s+(?:invalid|incorrect|wrong)|(?:sign[ -]?in|log[ -]?in)\s+failed)\b/i.test(text);
  });
// A sign-in or sign-up form the fixed steps cannot hold, described field by field as the page shows it.
// It is chosen by its structure, not its words: the person types every value, and many sites wrap a whole
// page in one form, so its text can be long. The text is empty when it was too long to read.
// Anything the card cannot show exactly, or the person cannot answer from it, stays in the Browser.
const describeFields = (form, belongs, text, buttons, selected = false) => {
  const document = form.ownerDocument, root = form.getRootNode(), location = document.location;
  if (blocked.test(text) || [...form.querySelectorAll('textarea,[contenteditable="true"],input[type="file"],input[type="radio"],input[type="range"],input[type="color"]')].some(visible)) return null;
  if (form.querySelector('.g-recaptcha,.h-captcha,.cf-turnstile')
    || [...form.querySelectorAll('iframe')].some(frame => /recaptcha|hcaptcha|turnstile|challenges\.cloudflare\.com/i.test(frame.getAttribute('src') || ''))) return null;
  const all = [...root.querySelectorAll('input,select')];
  const controls = all.filter(control => belongs(control) && visible(control) && !control.disabled && !control.readOnly
    && !['hidden','submit','button','image','reset'].includes(control.type));
  if (!controls.length || controls.length > 12) return null;
  const submits = buttons.filter(button => {
    if (!belongs(button) || !visible(button)) return false;
    const action = label(button);
    if (/^(?:show|hide)(?:\/hide)?\s+password$/i.test(action)
      || /resend|(?:edit|change)\s+(?:your\s+)?email|forgot|reset|(?:sign[\s-]*(?:in|up)|log[\s-]*in|continue)\s+with\b(?!\s+(?:e-?mail|phone|password|(?:a\s+)?(?:one[\s-]*time\s+)?code)\b)/i.test(action)) return false;
    return selected || (form.tagName === 'FORM' && button.type === 'submit') || signInSubmit(button) || signUpSubmit.test(action);
  });
  if (submits.length !== 1) return null;
  const submitLabel = clean(label(submits[0]), 80);
  if (!submitLabel || blocked.test(submitLabel)) return null;
  const actions = destinations(form, submits[0]);
  if (!actions) return null;
  const { destination } = actions;
  // The account is the email or phone box. Without one, the text box just before the password, such as
  // "Enrollment No/Username", names it only on a first step: on a later step it may be a workspace, never locked.
  const firstPassword = controls.findIndex(control => control.type === 'password');
  const account = controls.find(control => control.tagName === 'INPUT' && (emailField(control) || control.type === 'tel' || control.getAttribute('autocomplete') === 'tel'));
  const identifier = account || firstPassword <= 0 ? undefined : controls.slice(0, firstPassword).reverse()
    .find(control => control.tagName === 'INPUT' && ['text', 'email'].includes(control.type) && !captchaControl(control));
  const fields = [];
  let captchas = 0;
  for (const control of controls) {
    const captcha = captchaControl(control);
    // The card shows the captcha image next to its box. Without one the person answers in the Browser.
    if (captcha && captchaImage(control) === null) return null;
    const field = describeField(control, captcha ? 'captcha' : control === account ? 'account' : control === identifier ? 'identifier' : undefined, checksValues(form, submits[0]));
    if (!field) return null;
    if (captcha) captchas++;
    fields.push(field);
  }
  // What the form is for is read even when its full text is too long: its own headings, the page's main
  // heading, its button, its fields and its address. A blocked purpose in any of them, such as "Reset your
  // password", keeps it in the Browser. A checkbox's text is a preference, such as "Use login email", never a purpose.
  const headings = [...form.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"],legend')].filter(visible).slice(0, 20)
    .concat([...root.querySelectorAll('h1')].filter(visible).slice(0, 5)).map(readText).join(' ');
  const labels = fields.filter(field => field.type !== 'checkbox').map(field => field.label).join(' ');
  const purpose = [text, headings, submitLabel, labels, pathWords(document)].join(' ');
  if (blocked.test(purpose) || blocked.test(fields.map(field => field.label).join(' '))
    || (blocked.test(document.title) && !signIn.test(document.title) && !signUp.test(document.title))) return null;
  // A password box makes this a sign-in or sign-up form. Two are a new password and its confirmation, which a
  // reset or change form asks for too, so only a page that says it signs up qualifies. Without a password box,
  // the page must say so ("Continue" alone also ends an ordinary signed-in form).
  const words = [purpose, document.title].join(' ');
  const saysSignUp = signUp.test(words) || signUpSubmit.test(submitLabel) || /\bcreate\s+(?:an?\s+|your\s+)?account\b/i.test(words);
  // A new password, alone or with its confirmation, is also what a reset or change form asks for.
  if ((controls.filter(control => control.type === 'password').length > 1
    || controls.some(control => /\bnew-password\b/.test(control.getAttribute('autocomplete') || ''))) && !saysSignUp) return null;
  if (firstPassword < 0 && !signIn.test(words) && !saysSignUp
    && !/\b(?:verification\s+code|verify|one[\s-]*time\s+(?:code|password|passcode))\b/i.test(words)) return null;
  // A captcha image whose box the page does not name cannot be paired, so the card would not show it.
  if (!captchas && [...form.querySelectorAll('img,canvas')].some(element => visible(element)
    && captchaWords.test([element.getAttribute('src'), element.getAttribute('alt'), element.id, element.getAttribute('class')].join(' ')))) return null;
  const shape = JSON.stringify({ step: 'fields', path: location.pathname, nativeAction: actions.action.href, action: destination.href,
    fields: controls.map(control => [all.indexOf(control), control.tagName, control.type, control.name, control.id, control.maxLength]),
    // Labels and placeholders can change as the person types; types, options and rules must not.
    // A ticked box or a chosen option is the person's answer, not a change of form.
    described: hash(JSON.stringify([fields.map(field => [field.label, field.placeholder]), submitLabel])),
    rules: hash(JSON.stringify([checksValues(form, submits[0]), fields.map(({ label, placeholder, checked, selected, filled, ...rule }) => rule)])),
    submit: [buttons.indexOf(submits[0]), submits[0].id, submits[0].name, submits[0].type, submits[0].tagName, submits[0].getAttribute('role')] });
  const passwords = controls.filter(control => control.type === 'password');
  const accounts = controls.filter(control => control.tagName === 'INPUT' && (emailField(control) || control.type === 'tel' || control.autocomplete === 'tel'));
  // A saved login answers only existing credentials. Public boxes are left exactly as the page has them.
  const eligible = !saysSignUp && !captchas && accounts.length === 1 && passwords.length === 1 && accounts[0] !== passwords[0]
    && (passwords[0].autocomplete === 'current-password' || signIn.test(words))
    && !/\b(?:new|confirm|repeat|create)\b/i.test([fieldLabel(passwords[0]), passwords[0].name.replace(/[_-]/g, ' '), passwords[0].id.replace(/[_-]/g, ' ')].join(' '))
    && !controls.some(control => codeField(control) || control.autocomplete === 'new-password')
    && controls.every(control => control === accounts[0] || control === passwords[0]
      || (!(control.type === 'checkbox' && control.required)
        && !/consent|agree|terms|permission|authoriz|grant/i.test(fieldLabel(control))
        && control.validity.valid && (!control.required || (control.tagName === 'SELECT'
          ? control.selectedIndex >= 0 && pickable(control.options[control.selectedIndex])
          : control.value.trim() !== ''))));
  const savedLogin = eligible ? { account: controls.indexOf(accounts[0]), password: controls.indexOf(passwords[0]),
    publicAnswers: controls.map(control => control === accounts[0] || control === passwords[0] ? null : publicAnswerIdentity(control)) } : undefined;
  return { step: 'fields', origin: location.origin, shape, invalid: invalidIn(form, controls), fields, submitLabel, controls, form,
    ...(savedLogin ? { savedLogin } : {}), email: [], password: [], code: [], submit: submits[0] };
};
const inspectRoot = (root, selection) => {
  const document = rootDocument(root), location = document.location;
  const unavailable = () => ({ step: 'browser', origin: location.origin, shape: '', invalid: false, candidateCount: 0 });
  let selectedRoot, selectedSubmit;
  if (selection) {
    try {
      const roots = root.querySelectorAll(selection.formSelector);
      if (roots.length !== 1 || !visible(roots[0])) return unavailable();
      selectedRoot = roots[0];
      const submits = selectedRoot.querySelectorAll(selection.submitSelector);
      if (submits.length !== 1 || !visible(submits[0])
        || !submits[0].matches('button,input[type="submit"],input[type="button"],[role="button"]')
        || submits[0].tagName === 'A') return unavailable();
      selectedSubmit = submits[0];
    } catch { return unavailable(); }
  }
  const inputs = [...root.querySelectorAll('input')];
  const buttons = selectedSubmit ? [selectedSubmit]
    : [...root.querySelectorAll('button,input[type="submit"],input[type="button"],[role="button"]')].filter(button => button.tagName !== 'A');
  const containers = selectedRoot ? [selectedRoot] : [...root.querySelectorAll('form')];
  if (!selection) for (const input of inputs.filter(input => !input.form && visible(input)
    && !['hidden','checkbox','radio','submit','button'].includes(input.type) && recognizableField(input))) {
    // Many apps nest the box deep below its button, so the walk is bounded by how much text it reads, not by depth.
    let depth = 0;
    for (let node = input.parentElement; node && node !== document.body && depth++ < 20; node = node.parentElement) {
      if (node.querySelector('form')) break;
      const { text, bounded } = scopedLoginText(node);
      if (excluded.test(text) || !bounded) break;
      const controls = buttons.filter(button => node.contains(button) && !button.form && visible(button));
      const submits = controls.filter(signInSubmit);
      // A side button beside the box, such as "Forgot email?" or "Create account", never ends the walk: the text
      // and the sign-in button decide what the box is for.
      const context = text + ' ' + submits.map(label).join(' ');
      if (excluded.test(context)) break;
      const localSignIn = signIn.test(context);
      const credentialField = passwordField(input) || codeField(input);
      const challenge = /\b(?:verification\s+code|check\s+(?:your\s+)?email|enter\s+(?:your\s+|the\s+)?(?:password|code)|one[\s-]*time\s+(?:code|password))\b/i.test(text);
      if (submits.length && (localSignIn || (credentialField && challenge))) {
        if (!containers.includes(node)) containers.push(node);
        break;
      }
    }
  }
  const candidates = [];
  const described = [];
  for (const form of containers) {
    if (!visible(form)) continue;
    const native = owningForm(form, selectedSubmit);
    const belongs = element => selection ? form.contains(element) && formOwner(element) === native
      : form.tagName === 'FORM' ? formOwner(element) === form : !element.form && form.contains(element);
    if (native && ([...native.elements].some(control => /^(INPUT|SELECT|TEXTAREA)$/.test(control.tagName)
      && !control.disabled && control.type !== 'hidden' && !belongs(control))
      || selectedSubmit && selectedSubmit.form && selectedSubmit.form !== native)) continue;
    const fields = inputs.filter(input => belongs(input) && visible(input) && !input.disabled && !input.readOnly && input.type !== 'hidden');
    const { text, bounded } = scopedLoginText(form);
    const description = describeFields(form, belongs, bounded ? text : '', buttons, !!selection);
    if (description) described.push(description);
    if (excluded.test(text)
      || fields.some(input => input.autocomplete === 'new-password')) continue;
    if (!bounded) continue;
    const submit = buttons.filter(button => {
      if (!belongs(button) || !visible(button)) return false;
      const action = label(button);
      if (/^(?:show|hide)(?:\/hide)?\s+password$/i.test(action)) return false;
      if (/resend|(?:edit|change)\s+(?:your\s+)?email/i.test(action)) return false;
      if (/sign[\s-]*up|register|create\s+(?:an?\s+)?account|forgot|reset|(?:sign[\s-]*in|log[\s-]*in|continue)\s+with\b(?!\s+(?:e-?mail|phone|password|(?:a\s+)?(?:one[\s-]*time\s+)?code)\b)/i.test(action)) return false;
      return !!selection || (form.tagName === 'FORM' && button.type === 'submit') || signInSubmit(button);
    });
    const context = text + ' ' + (submit.length ? submit : buttons.filter(button => belongs(button) && visible(button))).map(label).join(' ');
    if (excluded.test(context) || (!signIn.test(context) && excluded.test(document.title))) continue;
    const localSignIn = signIn.test(context);
    if ([...form.querySelectorAll('select,textarea,[contenteditable="true"]')].some(visible)) continue;
    if (submit.length !== 1) continue;
    const actions = destinations(form, submit[0]);
    if (!actions) continue;
    const { destination } = actions;
    if (!selection && !localSignIn && !/sign[\s-]*in|log[\s-]*in|login|verification|verify|continue|next|enter\s+(?:your\s+)?password/i.test(context + ' ' + document.title)) continue;
    const code = fields.filter(codeField);
    const password = fields.filter(input => !code.includes(input) && passwordField(input));
    const email = fields.filter(emailField);
    const other = fields.filter(input => ![...email,...password,...code].includes(input)
      && !['checkbox','radio','submit','button'].includes(input.type));
    if (other.length || fields.some(input => input.required && ['checkbox','radio'].includes(input.type))
      || email.length > 1 || password.length > 1 || (code.length && (password.length || email.length))) continue;
    let step = 'browser';
    if (code.length === 1 || (code.length > 1 && code.length <= 8 && code.every(input => input.maxLength === 1))) step = 'code';
    else if (password.length) step = email.length ? 'email_password' : 'password';
    else if (email.length && (selection || localSignIn || (form.tagName === 'FORM' && (signIn.test(document.title) || signIn.test(pathWords(document)))))) step = 'email';
    if (step === 'browser') continue;
    const shape = JSON.stringify({ step, path: location.pathname,
      nativeAction: actions.action.href, action: destination.href,
      fields: [...email,...password,...code].map(input => [inputs.indexOf(input),input.type,input.name,input.id,input.autocomplete,input.maxLength]),
      submit: [buttons.indexOf(submit[0]),submit[0].id,submit[0].name,submit[0].type,submit[0].tagName,submit[0].getAttribute('role')] });
    // The card shows these fields with the page's own labels. A split code, or a field the page does not label, keeps the card's own wording.
    const pageFields = code.length > 1 ? [] : fields.filter(input => [...email,...password,...code].includes(input))
      .map(input => describeField(input, email.includes(input) ? 'email' : password.includes(input) ? 'password' : 'code', checksValues(form, submit[0])));
    const submitLabel = clean(label(submit[0]), 80);
    const accountType = email.some(input => input.type === 'email' || input.autocomplete === 'email'
      || /^email$/i.test(input.name || input.id)) ? 'email' : 'text';
    candidates.push({ step, accountType, origin: location.origin, shape, invalid: invalidIn(form, fields), email, password, code, submit: submit[0], form,
      ...(pageFields.length && pageFields.every(Boolean) ? { fields: pageFields } : {}), ...(submitLabel ? { submitLabel } : {}) });
  }
  // A form the fixed steps hold wins, as before. Only a page with none of those offers its one described form.
  const others = described.filter(description => !candidates.some(candidate => candidate.form === description.form));
  const chosen = candidates.length === 1 ? candidates[0] : candidates.length === 0 && others.length === 1 ? others[0] : null;
  if (chosen && selection) chosen.shape = JSON.stringify({ ...JSON.parse(chosen.shape), selection });
  return chosen ? { ...chosen, ...(selection ? { selection } : {}), candidateCount: 1 }
    : { step: 'browser', origin: location.origin, shape: '', invalid: false, candidateCount: candidates.length + others.length };
};
const inspect = (selection, scope) => {
  const unavailable = count => ({ step: 'browser', origin: location.origin, shape: '', invalid: false, candidateCount: count });
  const bound = scope ? resolveRoot(scope) : null;
  if (scope && !bound) return unavailable(0);
  const roots = scope ? [{ root: bound, path: scope.path }] : formRoots();
  if (!roots) return unavailable(0);
  const found = [];
  let count = 0;
  for (const { root, path } of roots) {
    const form = inspectRoot(root, selection);
    count += form.candidateCount;
    if (form.step === 'browser') continue;
    form.root = rootScope(path);
    form.shape = JSON.stringify({ ...JSON.parse(form.shape), root: form.root });
    found.push(form);
  }
  return count === 1 && found.length === 1 ? found[0] : unavailable(count);
};`;

export function loginFormExpressionFor(selection?: LoginFormSelection, origin?: string, root?: LoginFormRoot,
  followup: readonly ("password" | "code")[] = []): string {
  return `(() => { ${formSource}
  const sameOrigin = ${origin ? `location.origin === ${JSON.stringify(origin)}` : 'true'};
  let found = inspect(sameOrigin ? ${JSON.stringify(selection) ?? 'undefined'} : undefined, sameOrigin ? ${JSON.stringify(root) ?? 'undefined'} : undefined);
  if (${followup.length > 0} && sameOrigin && found.step === 'browser') {
    const nextRoot = continuedRootScope(${JSON.stringify(root) ?? 'undefined'});
    if (nextRoot) {
      const next = inspect(undefined, nextRoot);
      if (${JSON.stringify(followup)}.includes(next.step)) found = next;
    }
  }
  const { step, accountType, origin, shape, invalid } = found;
  const fieldInputs = [...document.querySelectorAll('input')].filter(input => visible(input)
    && !['hidden','checkbox','radio','submit','button','search'].includes(input.type) && input.name !== 'q');
  const observed = {
    candidateCount: found.candidateCount,
    // Lowercase words stay. Anything else may be an identifier or token and never leaves the page.
    path: '/' + location.pathname.split('/').slice(1, 9).map(segment => (segment === '' || /^[a-z]+(?:[-_][a-z]+)*$/.test(segment)) && segment.length <= 30 ? segment
      : /^[0-9a-f-]{12,}$/i.test(segment) || /\\d{4,}/.test(segment) ? ':id' : segment.length > 30 ? ':long' : ':x').join('/'),
    submitDisabled: found.submit ? !!(found.submit.disabled || found.submit.getAttribute('aria-disabled') === 'true') : undefined,
    inputFilled: fieldInputs.some(input => input.value.length > 0),
    inputFocused: fieldInputs.includes(document.activeElement),
    alertVisible: [...document.querySelectorAll('[role="alert"]')].some(element => visible(element) && element.textContent.trim().length > 0)
  };
  let oidc;
  try{
    const params=new URL(location.href).searchParams;
    const redirect=params.get('redirect_uri'),clientId=params.get('client_id');
    if(redirect&&clientId&&clientId.length<=256){
      const url=new URL(redirect);
      if(url.protocol==='https:'&&!url.username&&!url.password&&url.origin.length<=200)oidc={applicationOrigin:url.origin,clientId};
    }
  }catch{}
  return { step, accountType, origin, shape, invalid, observed, ...(found.savedLogin ? { savedLogin: found.savedLogin } : {}), ...(found.root ? { root: found.root } : {}), ...(found.selection ? { selection: found.selection } : {}), ...(found.fields ? { fields: found.fields } : {}),
    ...(found.submitLabel ? { submitLabel: found.submitLabel } : {}),
    ...(found.fields && !checksValues(found.form, found.submit) ? { noValidate: true } : {}), ...(oidc?{oidc}:{}) };
})()`;
}

export const loginFormExpression = loginFormExpressionFor();

/**
 * The captcha image of the page's described form, read from the image the page
 * already loaded, so the card shows that same captcha. Nothing on the page
 * moves, scrolls or resizes. Returns the form's shape with the image only.
 */
export const captchaImageExpressionFor = (selection?: LoginFormSelection, root?: LoginFormRoot) => `(() => { ${formSource}
  const found = inspect(${JSON.stringify(selection) ?? 'undefined'}, ${JSON.stringify(root) ?? 'undefined'});
  if (found.step !== 'fields') return null;
  const index = found.fields.findIndex(field => field.role === 'captcha');
  const image = index < 0 ? null : captchaImage(found.controls[index]);
  const data = image ? elementImage(image) : null;
  return data ? { shape: found.shape, data } : null;
})()`;

export const captchaImageExpression = captchaImageExpressionFor();


/**
 * What the page reports after it was asked to type and press the submit control.
 * Only `clicked` means the control was pressed. Every other value is a known
 * "nothing was sent", so the caller may let the person try again.
 */
export type LoginSubmitOutcome = "clicked" | "page_changed" | "fields_missing" | "not_enabled";
export const LOGIN_SUBMIT_OUTCOMES: readonly LoginSubmitOutcome[] = ["clicked", "page_changed", "fields_missing", "not_enabled"];

/**
 * Types the credential, then presses the submit control once the page enables it.
 *
 * A framework page enables its button a moment after the input event. The page
 * tells us when with a DOM change, so this waits for that change and presses at
 * once. There is no fixed delay. `waitMs` only bounds the wait, so a page that
 * never enables its button cannot hold the call open. With `waitMs` of 0 it
 * checks once, as a person pressing an already-enabled button would.
 */
export function submitLoginFormExpression(expected: LoginForm, credential: LoginCredential, waitMs = 0, savedFields = false): string {
  return `(async () => { ${formSource}
    const expected = ${JSON.stringify(expected)};
    const credential = ${JSON.stringify(credential)};
    const waitMs = ${Math.max(0, Math.floor(waitMs))};
    const savedFields = ${savedFields};
    const current = inspect(expected.selection, expected.root);
    if (current.step !== expected.step || current.origin !== expected.origin || current.shape !== expected.shape || current.step === 'browser') return 'page_changed';
    const savedMatches = form => !savedFields || (form.savedLogin && expected.savedLogin
      && JSON.stringify(form.savedLogin) === JSON.stringify(expected.savedLogin));
    if (!savedMatches(current)) return 'page_changed';
    if (current.email.length && typeof credential.email !== 'string') return 'fields_missing';
    if (current.password.length && typeof credential.password !== 'string') return 'fields_missing';
    if (current.code.length && (typeof credential.passcode !== 'string' || (current.code.length > 1 && credential.passcode.length !== current.code.length))) return 'fields_missing';
    const values = credential.fields;
    if (current.step === 'fields' && (!Array.isArray(values) || values.length !== current.controls.length
      || current.controls.some((control, index) => savedFields && values[index] === null ? false : control.type === 'checkbox' ? typeof values[index] !== 'boolean'
        // A kept box must still hold the value the page had, since it is never typed into.
        : values[index] === null ? control.tagName !== 'INPUT' || control.value === ''
        : typeof values[index] !== 'string' || (control.tagName === 'SELECT' && values[index] !== control.value
          && ![...control.options].some(option => pickable(option) && option.value === values[index]))))) return 'fields_missing';
    const set = (input, value) => {
      if (input.tagName === 'SELECT') {
        // The option the card showed is an enabled one, never a disabled prompt that shares its value, such as an empty "None".
        const index = [...input.options].findIndex(option => pickable(option) && option.value === value);
        if (index >= 0) input.selectedIndex = index;
      } else Object.getOwnPropertyDescriptor(input.ownerDocument.defaultView.HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new input.ownerDocument.defaultView.Event('input', { bubbles: true, composed: true }));
      input.dispatchEvent(new input.ownerDocument.defaultView.Event('change', { bubbles: true, composed: true }));
    };
    // Recheck the destination after framework input handlers ran. A null means the control is not enabled yet.
    // Typing can change a label's live text, such as an inline "Required" that goes away. Only the form's structure must hold.
    const structure = shape => { try { const parsed = JSON.parse(shape); delete parsed.described; return JSON.stringify(parsed); } catch { return shape; } };
    const unchanged = next => next.origin === expected.origin && structure(next.shape) === structure(expected.shape)
      && next.form === current.form && next.submit === current.submit && savedMatches(next)
      && (current.step === 'fields' ? next.controls.length === current.controls.length && next.controls.every((control, index) => control === current.controls[index])
        : ['email','password','code'].every(kind => next[kind].length === current[kind].length && next[kind].every((control, index) => control === current[kind][index])));
    const sent = current.step === 'fields' ? current.controls.map((control, index) => [control, values[index]])
      : [...current.email.map(control => [control, credential.email]), ...current.password.map(control => [control, credential.password]),
        ...current.code.map((control, index) => [control, current.code.length > 1 ? credential.passcode[index] : credential.passcode])];
    const kept = sent.map(([control, answer]) => answer === null ? { value: control.value, checked: control.checked } : null);
    for (const [control, answer] of sent) {
      if (answer === null) continue;
      if (!unchanged(inspect(expected.selection, expected.root))) return 'page_changed';
      if (control.type === 'checkbox') { if (control.checked !== answer) control.click(); }
      else set(control, answer);
    }
    const ready = () => {
      const next = inspect(expected.selection, expected.root);
      if (!unchanged(next)) return { outcome: 'page_changed' };
      if (next.submit.disabled || next.submit.getAttribute('aria-disabled') === 'true') return null;
      return { submit: next.submit, next };
    };
    let state = ready();
    if (state === null && waitMs > 0) {
      state = await new Promise(resolve => {
        const finish = value => { observer.disconnect(); clearTimeout(timer); resolve(value); };
        const observer = new current.form.ownerDocument.defaultView.MutationObserver(() => { const value = ready(); if (value !== null) finish(value); });
        const timer = setTimeout(() => finish(null), waitMs);
        observer.observe(current.form.getRootNode(), { subtree: true, childList: true, attributes: true });
        if (current.form.ownerDocument !== document) observer.observe(document, { subtree: true, childList: true, attributes: true });
      });
    }
    if (state === null) return 'not_enabled';
    if (state.outcome) return state.outcome;
    // The controls about to be sent are read again, since the page may have replaced them or its own handlers may
    // have changed an answer, such as a dropdown that restores its default. Only formatting may differ: a phone
    // box's spacing and punctuation, an email's case, and surrounding spaces. Everything else must match exactly.
    const live = state.next;
    const digits = value => value.replace(/\\D/g, '');
    const holds = (control, answer, index) => {
      if (answer === null) return savedFields ? control.value === kept[index].value && control.checked === kept[index].checked : control.value !== '';
      if (typeof answer === 'boolean') return control.checked === answer;
      if (control.value === answer) return true;
      if (control.tagName !== 'INPUT' || control.type === 'password') return false;
      if (control.type === 'tel') return digits(answer) !== '' && digits(control.value) === digits(answer);
      return control.type === 'email' || control.autocomplete === 'email' ? control.value.trim().toLowerCase() === answer.trim().toLowerCase() : control.value.trim() === answer.trim();
    };
    const liveSent = current.step === 'fields' ? live.controls.map((control, index) => [control, values[index]])
      : [...live.email.map(control => [control, credential.email]), ...live.password.map(control => [control, credential.password]),
        ...live.code.map((control, index) => [control, live.code.length > 1 ? credential.passcode[index] : credential.passcode])];
    if (liveSent.some(([control, answer], index) => !holds(control, answer, index))) return 'page_changed';
    // A form the browser would refuse to send, such as a value outside the page's pattern, is never reported as sent.
    if (checksValues(live.form, state.submit) && liveSent.some(([control]) => typeof control.checkValidity === 'function' && !control.checkValidity())) return 'fields_missing';
    const native = owningForm(live.form, state.submit);
    if (checksValues(live.form, state.submit) && native && !native.checkValidity()) return 'fields_missing';
    state.submit.click();
    return 'clicked';
  })()`;
}

export type PrivateLoginContinuationMode = "retry" | "email_code";
export interface PrivateLoginContinuation { kind: "email" | "email_code" | "resend" | "code_ready"; shape: string; invalid: boolean }

/** Reuse only the private challenge account; never read a password or verification code. */
export function privateLoginContinuationExpression(expected: { origin: string; account: string; selection?: LoginFormSelection }, mode: PrivateLoginContinuationMode,
  submittedShape?: string): string {
  return `(() => { ${formSource}
    const expected = ${JSON.stringify(expected)};
    if (location.origin !== expected.origin) return ${submittedShape === undefined ? "null" : "false"};
    const current = inspect(expected.selection);
    const root = current.form?.getRootNode() || document;
    const describe = () => {
      if (current.step === 'email') return { kind: 'email', shape: current.shape, invalid: current.invalid };
      if (${JSON.stringify(mode)} === 'email_code' && current.step === 'code') return { kind: 'code_ready', shape: current.shape, invalid: current.invalid };
      const resend = ${JSON.stringify(mode)} === 'retry' && current.step === 'code';
      if (!resend && (!['password','email_password','code'].includes(current.step))) return null;
      if (current.email.some(input => input.value && input.value.trim() !== expected.account)) return null;
      const controls = [...root.querySelectorAll('button,a')];
      const candidates = controls.filter(element => {
        if (!visible(element) || element.disabled || element.getAttribute('aria-disabled') === 'true') return false;
        if (element.tagName === 'A' && new URL(element.href, location.href).origin !== expected.origin) return false;
        const label = (element.getAttribute('aria-label') || element.textContent || '').trim()
          .replace(/^(?:didn['’]t|did not)\\s+receive\\s+(?:a|the)\\s+code\\??\\s*/i, '');
        return resend ? /^(?:resend(?:\\s+(?:code|email|verification\\s+code))?|send\\s+(?:a\\s+)?(?:new|another)\\s+code)$/i.test(label)
          : /^(?:(?:use|sign\\s*in\\s+with)\\s+(?:an?\\s+)?email\\s+code|email\\s+(?:me\\s+)?(?:a\\s+)?code|send\\s+(?:me\\s+)?(?:an?\\s+)?email\\s+code)$/i.test(label);
      });
      if (candidates.length !== 1) return null;
      const control = candidates[0];
      return { kind: resend ? 'resend' : 'email_code', invalid: current.invalid,
        shape: JSON.stringify([current.shape, controls.indexOf(control), control.tagName,
          control.getAttribute('aria-label'), control.textContent, control.getAttribute('href')]) };
    };
    const action = describe();
    ${submittedShape === undefined ? "return action;" : `
    if (!action || action.kind === 'code_ready' || action.shape !== ${JSON.stringify(submittedShape)}) return false;
    if (action.kind === 'email') {
      current.email.forEach(input => {
        const win = input.ownerDocument.defaultView;
        Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value').set.call(input, expected.account);
        input.dispatchEvent(new win.Event('input', { bubbles: true, composed: true }));
        input.dispatchEvent(new win.Event('change', { bubbles: true, composed: true })); });
      const next = inspect(expected.selection, current.root);
      if (next.origin !== expected.origin || next.shape !== current.shape || next.form !== current.form || next.submit !== current.submit
        || next.submit.disabled || next.submit.getAttribute('aria-disabled') === 'true') return false;
      next.submit.click();
    } else {
      const controls = [...root.querySelectorAll('button,a')];
      const index = JSON.parse(action.shape)[1];
      controls[index].click();
    }
    return true;`}
  })()`;
}

/**
 * Clicks one unambiguous same-origin sign-in entry, never a provider or consent entry.
 */
export const signInLinkExpression = (origin: string) => `(() => { ${formSource}
  if (location.origin !== ${JSON.stringify(origin)}) return false;
  const roots = formRoots();
  if (!roots) return false;
  const candidates = roots.flatMap(({ root }) => [...root.querySelectorAll('a[href],button,[role=button],[role=link]')]).filter(el => {
    if (!visible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    const text = (el.getAttribute('aria-label') || el.innerText || el.textContent || el.value || '').replace(/\\s+/g, ' ').trim();
    if (!text || excluded.test(text) || /(?:with|using)\\s|google|facebook|apple|oauth|sso/i.test(text)) return false;
    let url;
    const href = el.getAttribute('href');
    if (href !== null) {
      try { url = new URL(href, el.ownerDocument.baseURI); } catch { return false; }
      if (url.origin !== location.origin || url.username || url.password || !/^https?:$/.test(url.protocol)
        || /oauth|authoriz|consent|callback|sso|signup|sign.up|register|reset|recover|forgot|delete|payment/i.test(url.pathname)
        || /[?&](?:provider|connection|client_id|redirect_uri|response_type|scope)=/i.test(url.search)) return false;
    } else if (el.tagName === 'A' || el.getAttribute('role') === 'link' || el.form || el.closest('form')) return false;
    return /^(?:log[ -]*in|sign[ -]*in|login)(?:\\s+(?:to|into)(?:\\s+(?:your|an?))?\\s+(?:account|workspace))?$/i.test(text)
      || /^(?:iniciar sesión|acceder|connexion|se connecter|anmelden|einloggen|accedi|entrar|登录|登入|ログイン|로그인)$/iu.test(text)
      || !!url && /\\/(?:login|log-in|signin|sign-in|sign_in)(?:\\/|$)/i.test(url.pathname);
  });
  if (candidates.length !== 1) return false;
  candidates[0].click();
  return true;
})()`;
