import { errorAlertEnvironment } from "./error-alert-routing.ts";
import { type PostHogEventSink } from "./posthog-events.ts";
import { diagnosticPostHogEventSink } from "./posthog-diagnostic-routing.ts";
import { PRIVATE_VISIBLE_SOURCE } from "./browser-private-observation.ts";
import { safeHost } from "./browser-login-telemetry.ts";

/**
 * Model-led private sign-in. Puffle drives a login page with its own browser
 * helpers and decides each step. Code owns one rule: a value the person types
 * into a private card never reaches the model. The model asks with
 * `ask_private(label)`, the person fills a card, and the model types the value
 * with `fill_private(selector, handle)` without ever reading it. Every
 * observation masks the known values.
 */

/** A handle the model may pass to `fill_private`. */
export const PRIVATE_INPUT_HANDLE = /^pi_[0-9a-f]{10}$/u;
/** A label in the model's own words, shown on the card. */
export const PRIVATE_INPUT_LABEL = /^[\p{L}\p{N} ._'(),:/+&?!@#%-]{1,80}$/u;

/**
 * The value and the other forms a page may show it in. All of them are masked,
 * so a page that echoes a phone number without its country code, or an email in
 * lower case, still reveals nothing.
 */
export function privateInputVariants(value: string): string[] {
  const variants = new Set<string>([value]);
  if (/^[\d\s()+.-]+$/u.test(value)) {
    const digits = value.replace(/\D/gu, "");
    if (digits.length >= 7) {
      variants.add(digits);
      if (digits.length > 10) variants.add(digits.slice(-10));
    }
  }
  if (value.includes("@")) variants.add(value.toLowerCase());
  return [...variants];
}

/**
 * Page source that collects the document and every open shadow root under it, so a field a site renders
 * inside a web component, such as X's chat passcode boxes, can be found. A plain selector is matched in
 * every root. A selector with ">>>" steps into the shadow root of each match before its next part, so
 * "x-passcode >>> input" names one component's own field.
 */
const DEEP_QUERY_SOURCE = `const roots=[document];
    for(let i=0;i<roots.length&&roots.length<500;i++)for(const node of roots[i].querySelectorAll('*'))if(node.shadowRoot)roots.push(node.shadowRoot);
    const deepAll=selector=>{
      if(!selector.includes('>>>'))return roots.flatMap(root=>[...root.querySelectorAll(selector)]);
      const parts=selector.split('>>>').map(part=>part.trim());
      let scopes=[document],found=[];
      parts.forEach((part,index)=>{
        found=(index===0?roots:scopes).flatMap(root=>[...root.querySelectorAll(part)]);
        scopes=found.map(node=>node.shadowRoot).filter(Boolean);
      });
      return found;
    };`;

/**
 * Types one stored value into one field, or one character into each of several
 * single-character fields (a split code), and returns only true or false.
 * It refuses anything that is not a plain visible text control, and any
 * control whose form would send the value to another website. Several matches
 * are accepted only when each holds exactly one character and there are as many
 * as the value has characters. Any other selector that matches more than one
 * field types nothing, so a broad selector cannot fill the wrong field.
 */
export function fillPrivateExpression(selector: string, value: string, expectedOrigin: string): string {
  return `(()=>{${PRIVATE_VISIBLE_SOURCE}
    if(location.origin!==${JSON.stringify(expectedOrigin)})return false;
    ${DEEP_QUERY_SOURCE}
    const found=deepAll(${JSON.stringify(selector)});
    if(!found.length)return false;
    const plain=e=>{
      if(!visible(e)||!['INPUT','TEXTAREA'].includes(e.tagName)||e.disabled||e.readOnly)return false;
      if(e.tagName==='INPUT'&&['hidden','checkbox','radio','submit','button','file','image','reset','range','color'].includes(e.type))return false;
      if(e.form){
        let destination;
        try{destination=new URL(e.form.getAttribute('action')||location.href,location.href);}catch{return false;}
        if(destination.origin!==location.origin)return false;
      }
      return true;
    };
    const write=(e,text)=>{
      const prototype=e.tagName==='INPUT'?HTMLInputElement.prototype:HTMLTextAreaElement.prototype;
      if(typeof e.focus==='function')e.focus();
      Object.getOwnPropertyDescriptor(prototype,'value').set.call(e,text);
      // composed lets a listener outside a web component hear a field inside it.
      e.dispatchEvent(new Event('input',{bubbles:true,composed:true}));
      e.dispatchEvent(new Event('change',{bubbles:true,composed:true}));
    };
    const text=${JSON.stringify(value)};
    if(found.length===1){
      if(!plain(found[0]))return false;
      write(found[0],text);
      return true;
    }
    const characters=[...text];
    if(found.length!==characters.length||!found.every(e=>e.tagName==='INPUT'&&e.maxLength===1&&plain(e)))return false;
    found.forEach((e,index)=>write(e,characters[index]));
    return true;
  })()`;
}

/**
 * Presses one visible, enabled button-like control on the expected website, waiting a short while for the
 * page to enable it after a fill. It returns 'submitted', 'not_enabled' or 'unavailable' and never page text.
 */
export function privateSubmitExpression(selector: string, expectedOrigin: string, waitMs = 3_000): string {
  return `(async()=>{${PRIVATE_VISIBLE_SOURCE}
    if(location.origin!==${JSON.stringify(expectedOrigin)})return 'unavailable';
    ${DEEP_QUERY_SOURCE}
    const found=deepAll(${JSON.stringify(selector)});
    if(found.length!==1)return 'unavailable';
    const control=found[0];
    if(!visible(control)||!control.matches('button,input[type="submit"],input[type="button"],[role="button"]'))return 'unavailable';
    const form=control.form;
    if(form){
      let destination;
      try{destination=new URL(control.getAttribute('formaction')||form.getAttribute('action')||location.href,location.href);}catch{return 'unavailable';}
      if(destination.origin!==location.origin)return 'unavailable';
      // A native GET submission would put the typed value in the URL, history and server logs.
      const submits=control.tagName==='BUTTON'?control.type==='submit':['submit','image'].includes(control.type);
      const method=(control.hasAttribute('formmethod')?control.getAttribute('formmethod'):form.getAttribute('method')||'get').toLowerCase();
      if(submits&&method!=='post')return 'unavailable';
    }
    const enabled=()=>control.isConnected&&!control.disabled&&control.getAttribute('aria-disabled')!=='true';
    if(!enabled())await new Promise(resolve=>{
      const observer=new MutationObserver(()=>{if(enabled())finish();});
      const timer=setTimeout(finish,${Math.max(0, Math.min(5_000, Math.floor(waitMs)))});
      function finish(){observer.disconnect();clearTimeout(timer);resolve();}
      observer.observe(control.getRootNode(),{attributes:true,childList:true,subtree:true});
    });
    if(!enabled())return 'not_enabled';
    control.click();
    return 'submitted';
  })()`;
}

/**
 * Lists the visible text fields of the page so the model can name the one to
 * fill. It reports how each field is labelled and sized and whether it already
 * holds text, and never what the text is. The model reads page text only, so
 * without this it can only guess selectors.
 */
export function listFieldsExpression(expectedOrigin?: string): string {
  return `(()=>{${PRIVATE_VISIBLE_SOURCE}
    ${expectedOrigin === undefined ? "" : `if(location.origin!==${JSON.stringify(expectedOrigin)})return null;`}
    ${DEEP_QUERY_SOURCE}
    const EXCLUDED=['hidden','checkbox','radio','submit','button','file','image','reset','range','color'];
    const fields=deepAll('input,textarea')
      .filter(e=>visible(e)&&!e.disabled&&!e.readOnly&&(e.tagName==='TEXTAREA'||!EXCLUDED.includes(e.type))).slice(0,40);
    const escape=value=>typeof CSS!=='undefined'&&CSS.escape?CSS.escape(value):value.replace(/[^a-zA-Z0-9_-]/g,'\\$&');
    const uniqueIn=(root,selector)=>{try{return root.querySelectorAll(selector).length===1;}catch{return false;}};
    // A path from the top of the field's own root: the document, or the shadow root of a component.
    const path=e=>{
      const parts=[];
      for(let node=e;node&&node.nodeType===1&&node!==document.documentElement;node=node.parentElement){
        const tag=node.tagName.toLowerCase();
        const parent=node.parentElement||node.parentNode;
        const same=parent&&parent.children?[...parent.children].filter(child=>child.tagName===node.tagName):[node];
        parts.unshift(same.length>1?tag+':nth-of-type('+(same.indexOf(node)+1)+')':tag);
      }
      return parts.join(' > ');
    };
    const localSelector=(e,root)=>{
      const tag=e.tagName.toLowerCase();
      if(e.id&&uniqueIn(root,'#'+escape(e.id)))return '#'+escape(e.id);
      const name=e.getAttribute('name');
      if(name&&uniqueIn(root,tag+'[name="'+name.replace(/"/g,'')+'"]'))return tag+'[name="'+name.replace(/"/g,'')+'"]';
      return path(e);
    };
    // A field inside a component is named by its host's selector, then ">>>", then its selector inside that root.
    const selectorOf=e=>{
      const root=e.getRootNode();
      const own=localSelector(e,root===document||!root.host?document:root);
      return root===document||!root.host?own:selectorOf(root.host)+' >>> '+own;
    };
    const labelOf=e=>{
      const aria=e.getAttribute('aria-label');
      if(aria)return aria;
      const labelled=(e.getAttribute('aria-labelledby')||'').trim().split(/\\s+/).map(id=>(e.getRootNode().getElementById?e.getRootNode():document).getElementById(id)).filter(Boolean).map(node=>node.textContent||'').join(' ');
      if(labelled.trim())return labelled;
      return [...(e.labels||[])].map(label=>label.textContent||'').join(' ');
    };
    const listed=fields.map(e=>({
      selector:selectorOf(e),tag:e.tagName.toLowerCase(),type:e.tagName==='INPUT'?e.type:'textarea',
      name:e.getAttribute('name')||'',label:labelOf(e),placeholder:e.getAttribute('placeholder')||'',
      autocomplete:e.getAttribute('autocomplete')||'',inputmode:e.getAttribute('inputmode')||'',
      maxlength:e.maxLength>0?e.maxLength:null,filled:!!e.value
    }));
    const singles=fields.filter(e=>e.tagName==='INPUT'&&e.maxLength===1);
    const splitSelector=singles.length>=2&&deepAll('input[maxlength="1"]').length===singles.length?'input[maxlength="1"]':null;
    return {fields:listed,splitCodeSelector:splitSelector};
  })()`;
}

const LISTED_TEXT_LIMIT = 120;
const LISTED_READ_LIMIT = 4000;
const LISTED_SELECTOR_LIMIT = 1000;

/** Bounds and masks the page's own field descriptions before the model reads them. */
export function listedFields(value: unknown, mask: (text: string) => string): { fields: Record<string, unknown>[]; splitCodeSelector: string | null } | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as { fields?: unknown; splitCodeSelector?: unknown };
  if (!Array.isArray(raw.fields)) return null;
  // Mask the whole text and only then shorten it. A cut value would no longer match the stored one,
  // so a text too long to mask whole is left out and never cut.
  const text = (item: unknown) => typeof item === "string" && item.length <= LISTED_READ_LIMIT
    ? mask(item.replace(/\s+/gu, " ").trim()).slice(0, LISTED_TEXT_LIMIT) : "";
  // A selector is not prose. It is kept whole, and a field whose selector would change is left out.
  const selectorOf = (item: unknown) => {
    if (typeof item !== "string" || item.length === 0 || item.length > LISTED_SELECTOR_LIMIT) return null;
    return mask(item) === item ? item : null;
  };
  const fields = raw.fields.slice(0, 40).flatMap(item => {
    if (typeof item !== "object" || item === null) return [];
    const field = item as Record<string, unknown>;
    const selector = selectorOf(field.selector);
    if (selector === null) return [];
    return [{
      selector, tag: text(field.tag), type: text(field.type), name: text(field.name), label: text(field.label),
      placeholder: text(field.placeholder), autocomplete: text(field.autocomplete), inputmode: text(field.inputmode),
      maxlength: typeof field.maxlength === "number" ? field.maxlength : null, filled: field.filled === true
    }];
  });
  return { fields, splitCodeSelector: raw.splitCodeSelector === 'input[maxlength="1"]' ? 'input[maxlength="1"]' : null };
}

export type PrivateInputStep = "asked" | "filled" | "fill_refused" | "submitted" | "submit_refused" | "renewed" | "renew_refused";
export type PrivateInputReason = "not_entered" | "wrong_website" | "field_unusable" | "no_page" | "expired";

export interface PrivateInputReport {
  readonly orgId: string;
  readonly sessionId: string;
  readonly memberId: string;
  readonly step: PrivateInputStep;
  readonly kind?: "text" | "secret";
  readonly origin?: string;
  readonly reason?: PrivateInputReason;
}

/** One bounded event per step. It carries no label, value, handle or page text. */
export function reportPrivateInput(report: PrivateInputReport,
  sink: PostHogEventSink | undefined = diagnosticPostHogEventSink({ orgId: report.orgId, memberId: report.memberId, sessionId: report.sessionId }),
  env: NodeJS.ProcessEnv = process.env): void {
  if (sink === undefined || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(report.orgId)) return;
  const sessionId = /^[A-Za-z0-9_.:@-]{1,256}$/u.test(report.sessionId) ? report.sessionId : undefined;
  const host = safeHost(report.origin);
  const release = env.PUFFLE_RELEASE_SHA ?? env.VERCEL_GIT_COMMIT_SHA ?? "unknown";
  try {
    sink.capture({
      distinctId: `org:${report.orgId}:private_input`,
      event: "private_input_step",
      properties: {
        puffle_organization_id: report.orgId,
        environment: errorAlertEnvironment(env),
        release: /^[A-Za-z0-9_.:-]{1,160}$/u.test(release) ? release : "unknown",
        ...(sessionId === undefined ? {} : { chat_id: sessionId, $ai_session_id: sessionId }),
        step: report.step,
        ...(report.kind === undefined ? {} : { kind: report.kind }),
        ...(host === undefined ? {} : { website_host: host }),
        ...(report.reason === undefined ? {} : { reason: report.reason }),
        $process_person_profile: false
      },
      groups: { organization: report.orgId },
      disableGeoip: true
    });
  } catch { return; }
}

/**
 * How the model uses the private card in the cloud browser for a value it must not see that is not a website
 * login. Logins keep the sign-in card.
 */
export const PRIVATE_INPUT_GUIDANCE =
  "For a value you must not see that is not a website login, such as a PIN, a passcode, an ID number or a security answer, use the private card. Never ask for it in chat. " +
  "Inspect current_tab() and call action private_input, mode ask, with its targetId, website set to the page's exact HTTPS origin, a short plain label such as 'X chat passcode', and kind secret for anything secret. " +
  "It returns a requestId and opens a private card in chat. End your turn and tell the person to type the value into that card. The chat continues by itself when they send it, so do not ask them to tell you. " +
  "Then call mode fields with the same targetId and website to list the page's text fields, including fields inside web components, and call mode fill with the requestId and the selector of the field from that list. " +
  "When the page needs its own button pressed after the value, also give fill submitSelector, because a script cannot run while a password field holds a value. " +
  "When a code is split across single-character boxes, give one selector that matches all of them, and fill types one character into each box, in page order. " +
  "fill works only on the website where the card was raised and returns only whether it typed. You never see the value, and it is hidden from everything you read. " +
  "Do not read, print or screenshot that field afterward. Then check the page with a script. ";
