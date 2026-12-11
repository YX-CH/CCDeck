import ReactDOM from "react-dom/client";
import App from "./App";
import { invoke } from "@tauri-apps/api/core";
import { initController } from "./lib/controller";
import { initUpdates } from "./lib/update";

// No StrictMode: its double-mounted effects would start every terminal process twice.
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(<App />);
void initController();
void initUpdates();

// The sidebar lets the system's window material show through where there is one
// (UI-DESIGN §3.5); until this resolves, and wherever it fails, the window is opaque.
invoke<string>("window_material").then(
  (material) => {
    document.documentElement.dataset.material = material;
  },
  () => {},
);
