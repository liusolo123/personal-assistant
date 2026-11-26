import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { initTheme } from "./shared/theme.ts";
import "./shared/theme.css";
import "./chat/chat.css";
import "./goals/goals.css";
import "./memory/memory.css";
import { App } from "./App.tsx";

initTheme();
const root = document.getElementById("root");
if (root) {
	createRoot(root).render(
		<StrictMode>
			<App />
		</StrictMode>,
	);
}
