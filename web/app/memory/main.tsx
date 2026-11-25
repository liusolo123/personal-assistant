import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { initTheme } from "../shared/theme.ts";
import "../shared/theme.css";
import "./memory.css";
import { MemoryApp } from "./MemoryApp.tsx";

initTheme();
const root = document.getElementById("root");
if (root) {
	createRoot(root).render(
		<StrictMode>
			<MemoryApp />
		</StrictMode>,
	);
}
