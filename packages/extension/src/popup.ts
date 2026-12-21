import { createPopupController, mountPopupUi } from "./popup-controller.js";
import { createBrowserWebExtApi } from "./webext-api.js";

const api = createBrowserWebExtApi();
const controller = createPopupController(api);

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => {
    void mountPopupUi(document, controller);
  });
} else {
  void mountPopupUi(document, controller);
}
