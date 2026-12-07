import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig, type Plugin } from 'vite';
import { config } from './src/lib/server/config';

const processState = globalThis as typeof globalThis & {
	veloceCoordinator?: Promise<typeof import('./src/lib/server/ws')>;
};

const webSocketServer: Plugin = {
	name: 'webSocketServer',
	configureServer(server) {
		const httpServer = server.httpServer;
		if (httpServer) {
			// A Vite restart replaces the HTTP listener in the same Node process.
			// Keep the coordinator that owns the existing engine children and queue.
			const coordinator = processState.veloceCoordinator ??= import('./src/lib/server/ws');
			void coordinator.then((module) => {
				module.setupWebSocketServer(httpServer as any);
			}).catch((err) => {
				if (processState.veloceCoordinator === coordinator) delete processState.veloceCoordinator;
				console.error('Failed to load WebSocket server:', err);
			});
		}
	}
};

export default defineConfig({
	plugins: [
		sveltekit({
			adapter: {
				name: 'veloce-dashboard',
				adapt(builder) {
					const output = 'dist/dashboard';
					builder.rimraf(output);
					builder.writeClient(output);
					builder.writePrerendered(output);
				}
			}
		}),
		webSocketServer
	],
	server: {
		host: '127.0.0.1',
		port: config.port,
		strictPort: true,
		watch: { ignored: ['**/src/lib/server/**'] }
	}
});
