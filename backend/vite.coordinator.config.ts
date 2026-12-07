import { defineConfig } from 'vite';

export default defineConfig({
	ssr: {
		noExternal: ['drizzle-orm']
	},
	build: {
		ssr: 'src/lib/server/ws.ts',
		outDir: 'dist/coordinator',
		rollupOptions: {
			output: { entryFileNames: 'index.mjs' }
		}
	}
});
