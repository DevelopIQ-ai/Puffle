export const BROWSER_ACTIONS = ["run", "close", "mark", "sign_in", "sign_up", "private_input"] as const;

export const BROWSER_HELPER_USAGE = {
  page_info: "page_info() returns viewport metadata. During document replacement it returns loading=True with pw=None and ph=None. Wait and make another observation; do not repeat preceding navigation or other actions. A loading result is not proof of the page contents.",
  new_tab: "new_tab(url) creates a tab, attaches to it, brings it to the front and waits up to 15 seconds for its document to load; new_tab() with no URL does not bring it to the front. To work in another owned tab later, call switch_tab(target). If still loading, it returns the target with a warning. Inspect that target before acting; do not repeat navigation.",
  activate_tab: "activate_tab(target) takes the target returned by new_tab() or list_tabs().",
  goto_url: "goto_url(url) sends navigation once and waits up to 15 seconds for its acknowledgement; call wait_for_load(timeout=15.0) separately. If its response times out, inspect the existing target without repeating navigation. Do not pass wait_for_load or wait_until to goto_url().",
  wait_for_load: "wait_for_load(timeout=15.0) returns a boolean; check it before assuming navigation finished.",
  upload_file: "upload_file(selector, path) requires both a CSS file-input selector and an absolute path accessible to Browser Harness. Verify or transfer a file written in the sandbox before uploading it here.",
  capture_screenshot: "capture_screenshot(path=None, full=False, max_dim=None) returns its saved path. Use max_dim=1800 to fit image bounds. The last captured image is returned as tool evidence."
} as const;
