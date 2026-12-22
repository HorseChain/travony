/** Entry: mounts the screen once and lets the page's green circle open it. */
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { VerifyApp, type Controls } from "./VerifyApp";
import "./styles.css";

let controls: Controls | null = null;
const host = document.createElement("div");
host.id = "tap-verify";
document.body.appendChild(host);
const root = createRoot(host);
flushSync(() => root.render(<VerifyApp register={(c) => { controls = c; }} />));

// Delegated, and synchronous inside the tap so iPhones will ask for motion access.
document.addEventListener("click", (e) => {
  if ((e.target as Element).closest?.("[data-tap-verify]")) controls?.tap();
});
