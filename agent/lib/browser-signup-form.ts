import { PRIVATE_VISIBLE_SOURCE } from "./browser-private-observation.ts";

export interface SignupFormSelection {
  website: string;
  formSelector: string;
  passwordSelector: string;
  confirmationSelector?: string;
  submitSelector: string;
}

export const SIGNUP_OUTCOMES = ["ready", "submitted", "page_changed", "validation_failed", "waiting", "form_unavailable", "private_input_required", "not_enabled"] as const;
export type SignupOutcome = typeof SIGNUP_OUTCOMES[number];

/** Runs only through the trusted runtime CDP path. Never returns page text or field values. */
export function signupFormExpression(selection: SignupFormSelection, operation: "inspect" | "submit" | "check", passwords: readonly string[], waitMs = 2_000): string {
  return `(async () => {
    ${PRIVATE_VISIBLE_SOURCE}
    const expected = ${JSON.stringify(selection)};
    const operation = ${JSON.stringify(operation)};
    const passwords = ${JSON.stringify(passwords)};
    const one = (root, selector) => {
      const elements = root.querySelectorAll(selector);
      return elements.length === 1 ? elements[0] : null;
    };
    if (location.origin !== expected.website) return 'page_changed';
    let root, fields, submit;
    try {
      root = one(document, expected.formSelector);
      if (!root || !visible(root)) return operation === 'check' ? 'page_changed' : 'form_unavailable';
      fields = [one(root, expected.passwordSelector), ...(expected.confirmationSelector ? [one(root, expected.confirmationSelector)] : [])];
      submit = one(root, expected.submitSelector);
    } catch { return 'form_unavailable'; }
    if (!submit || !visible(submit) || !submit.matches('button,input[type="submit"],input[type="button"],[role="button"]')
      || fields.some(field => !field || !visible(field) || field.tagName !== 'INPUT' || field.type !== 'password'
        || field.autocomplete === 'current-password' || field.disabled || field.readOnly)
      || new Set(fields).size !== fields.length) return 'form_unavailable';
    const allPasswords = [...root.querySelectorAll('input')].filter(field => field.type === 'password' || ['new-password','current-password'].includes(field.autocomplete));
    if (allPasswords.some(field => !fields.includes(field))) return 'form_unavailable';
    const form = submit.form;
    if (form && (!root.contains(form) && root !== form || fields.some(field => field.form !== form))) return 'form_unavailable';
    const safeMethod = () => !form || !['submit', 'image'].includes(submit.type)
      || (submit.hasAttribute('formmethod') ? submit.getAttribute('formmethod').toLowerCase() : form.method) === 'post';
    if (operation !== 'check' && !safeMethod()) return 'form_unavailable';
    let destination;
    try { destination = new URL(submit.getAttribute('formaction') || form?.getAttribute('action') || location.href, location.href); }
    catch { return 'form_unavailable'; }
    if (destination.origin !== expected.website || destination.username || destination.password) return 'form_unavailable';
    const purpose = [...root.querySelectorAll('h1,h2,h3,h4,[role="heading"],legend')].map(node => node.textContent).join(' ')
      + ' ' + (submit.getAttribute('aria-label') || submit.textContent || submit.value || '');
    if (/reset|recover|forgot|change.{0,20}password|delete|payment|purchase/i.test(purpose)) return 'form_unavailable';
    if (!/sign[ -]?up|register|registration|create|join|new.{0,20}account/i.test(purpose)
      && !fields.every(field => field.autocomplete === 'new-password')) return 'form_unavailable';
    const set = (field, value) => {
      const view = field.ownerDocument.defaultView;
      Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, 'value').set.call(field, value);
      field.dispatchEvent(new view.Event('input', { bubbles: true }));
      field.dispatchEvent(new view.Event('change', { bubbles: true }));
    };
    const rejected = native => {
      if (native && [...root.querySelectorAll('input,select,textarea')].some(field => !field.disabled && field.validity?.valid === false)) return true;
      const controls = [...root.querySelectorAll('input')].filter(field => visible(field) && !field.disabled && !field.readOnly && field.type !== 'hidden');
      const verification = text => /verif|confirm.{0,30}(?:email|account)|check.{0,30}(?:email|inbox)|account.{0,30}created|registered successfully/i.test(text);
      const verificationHelp = text => /^[^.!?;]*\\b(?:will (?:send|receive)|will be sent|(?:we|you)['’]ll (?:send|receive))\\b[^.!?;]*[.!?]?$/i.test(text.trim())
        && !/\\b(?:must|need|required|pending|failed|invalid|error|created|check)\\b/i.test(text);
      const linkedErrors = controls.flatMap(field => ['aria-errormessage', 'aria-describedby'].flatMap(attribute =>
          (field.getAttribute(attribute) || '').split(/\\s+/u).map(id => document.getElementById(id))
            .filter(node => node && root.contains(node) && (attribute === 'aria-errormessage'
              ? field.getAttribute('aria-invalid') === 'true'
              : verification(node.textContent) && !verificationHelp(node.textContent)))));
      const alerts = [...root.querySelectorAll('[role="alert"],.error-message,.field-error,[data-error]'), ...linkedErrors].filter(visible);
      if (alerts.some(alert => verification(alert.textContent))) return false;
      return fields.some(field => field.getAttribute('aria-invalid') === 'true')
        || controls.some(field => {
          const identity = [field.name, field.id, field.autocomplete, field.getAttribute('aria-label') || ''].join(' ');
          return field.getAttribute('aria-invalid') === 'true' && !/verif|code|otp|token/i.test(identity)
            && (field.type === 'email' || /user.?name|e.?mail/i.test(identity));
        })
        || alerts.some(alert => /username|e-?mail|password|account/i.test(alert.textContent)
          && /invalid|incorrect|unavailable|not available|already (?:exists|taken|registered|in use)|(?:does|do) not match|mismatch|too (?:short|long|weak)|must (?:be|have|contain)|rejected/i.test(alert.textContent));
    };
    const inspect = (native = false) => {
      if (!root.isConnected || location.origin !== expected.website || !visible(root)) return 'page_changed';
      if (fields.some(field => field.value !== '' && !passwords.includes(field.value))) return 'private_input_required';
      if (fields.some(field => passwords.includes(field.value)) && rejected(native)) {
        // Only a known rejection may clear this operation's generated password.
        for (const field of fields) if (passwords.includes(field.value)) set(field, '');
        return 'validation_failed';
      }
      return fields.some(field => field.value !== '') ? 'waiting' : 'page_changed';
    };
    if (operation === 'inspect') return fields.some(field => field.value !== '') ? 'private_input_required' : 'ready';
    if (operation === 'check') return inspect();
    if (passwords.length !== 1 || fields.some(field => field.value !== '')) return 'private_input_required';
    for (const field of fields) set(field, passwords[0]);
    if (rejected(true)) return inspect(true);
    const enabled = () => submit.isConnected && !submit.disabled && submit.getAttribute('aria-disabled') !== 'true';
    if (!enabled()) {
      await new Promise(resolve => {
        const observer = new MutationObserver(() => { if (enabled()) finish(); });
        const timer = setTimeout(finish, ${Math.max(0, Math.min(5_000, Math.floor(waitMs)))});
        function finish() { observer.disconnect(); clearTimeout(timer); resolve(); }
        observer.observe(root, { attributes: true, childList: true, subtree: true });
        if (enabled()) finish();
      });
    }
    if (!enabled()) {
      // Nothing was submitted; release only the generated values, not another input.
      for (const field of fields) if (field.value === passwords[0]) set(field, '');
      return 'not_enabled';
    }
    const currentPasswords = [...root.querySelectorAll('input')].filter(field => field.type === 'password' || ['new-password','current-password'].includes(field.autocomplete));
    if (location.origin !== expected.website || !root.isConnected || !visible(root) || one(root, expected.submitSelector) !== submit
      || currentPasswords.length !== fields.length || currentPasswords.some(field => !fields.includes(field))
      || !fields.every(field => field.isConnected && root.contains(field) && visible(field) && field.type === 'password'
        && field.autocomplete !== 'current-password' && !field.disabled && !field.readOnly && field.value === passwords[0])
      || !safeMethod() || submit.form !== form || form && fields.some(field => field.form !== form)
      || new URL(submit.getAttribute('formaction') || form?.getAttribute('action') || location.href, location.href).origin !== expected.website) return 'form_unavailable';
    submit.click();
    return 'submitted';
  })()`;
}
