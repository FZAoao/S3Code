/**
 * S3Code — browser automation (computer use over the web).
 */

export { CdpBrowser, findBrowserExecutable } from "./cdp.js";
export type { BrowserLaunchOptions, BoundingBox } from "./cdp.js";
export { createBrowserTool, BROWSER_ACTIONS } from "./tool.js";
export type { BrowserToolOptions } from "./tool.js";