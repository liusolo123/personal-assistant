import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	root: resolve(import.meta.dirname, "web/app"),
	base: "/",
	plugins: [react()],
	build: {
		outDir: resolve(import.meta.dirname, "web/main-chat/dist"),
		emptyOutDir: true,
		assetsDir: "assets",
		cssTarget: ["chrome87", "safari14", "firefox78"],
		sourcemap: false,
		rollupOptions: {
			input: {
				index: resolve(import.meta.dirname, "web/app/index.html"),
				goals: resolve(import.meta.dirname, "web/app/goals.html"),
				memory: resolve(import.meta.dirname, "web/app/memory.html"),
			},
		},
	},
});
