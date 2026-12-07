import { createServer } from 'node:http';
import { createReadStream, readdirSync } from 'node:fs';
import { extname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { coordinatorHost, coordinatorPort, setupWebSocketServer } from './dist/coordinator/index.mjs';

const dashboard = fileURLToPath(new URL('./dist/dashboard/', import.meta.url));
const contentTypes = {
	'.html': 'text/html; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.json': 'application/json',
	'.svg': 'image/svg+xml',
	'.txt': 'text/plain; charset=utf-8'
};

const assets = new Map();
for (const entry of readdirSync(dashboard, { recursive: true, withFileTypes: true })) {
	const type = contentTypes[extname(entry.name)];
	if (!entry.isFile() || !type) continue;
	const file = resolve(entry.parentPath, entry.name);
	const requestPath = '/' + relative(dashboard, file).replaceAll('\\', '/');
	if (requestPath.split('/').some((part) => part.startsWith('.'))) continue;
	assets.set(requestPath, { file, type });
}

const server = createServer((req, res) => {
	if (req.method !== 'GET' && req.method !== 'HEAD') {
		res.writeHead(405, { Allow: 'GET, HEAD' }).end();
		return;
	}
	const pathname = req.url?.split('?', 1)[0];
	const asset = assets.get(pathname === '/' ? '/index.html' : pathname);
	if (!asset) {
		res.writeHead(404).end();
		return;
	}
	res.setHeader('Content-Type', asset.type);
	res.setHeader('Cache-Control', pathname?.startsWith('/_app/immutable/') ? 'public, max-age=31536000, immutable' : 'no-cache');
	res.setHeader('X-Content-Type-Options', 'nosniff');
	if (req.method === 'HEAD') {
		res.end();
		return;
	}
	const stream = createReadStream(asset.file);
	stream.on('error', () => {
		if (res.headersSent) res.destroy();
		else res.writeHead(500).end();
	});
	res.on('close', () => stream.destroy());
	stream.pipe(res);
});
server.listen(coordinatorPort, coordinatorHost, () => setupWebSocketServer(server));
