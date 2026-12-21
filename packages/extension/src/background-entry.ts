import { createBackgroundController } from "./background.js";
import { createBrowserWebExtApi } from "./webext-api.js";

const api = createBrowserWebExtApi();
const controller = createBackgroundController({ api });
void controller.start();
