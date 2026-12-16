import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketOutbox } from '../src/lib/server/wsOutbox';

function client() {
	const socket = { readyState: 1 as const, bufferedAmount: 1024 * 1024, send: vi.fn(), terminate: vi.fn() };
	return { socket, outbox: new WebSocketOutbox(socket) };
}

afterEach(() => vi.useRealTimers());

describe('WebSocket outbox', () => {
	it('coalesces progress by job and leaves other jobs intact on completion', () => {
		vi.useFakeTimers();
		const { socket, outbox } = client();
		outbox.send('old', 'one', true);
		outbox.send('latest', 'one', true);
		outbox.send('other', 'two', true);
		outbox.send('completed', 'one');
		socket.bufferedAmount = 0;
		vi.advanceTimersByTime(50);
		expect(socket.send.mock.calls).toEqual([['completed'], ['other']]);
	});

	it('flushes only the latest progress and bounds the number of pending jobs', () => {
		vi.useFakeTimers();
		const { socket, outbox } = client();
		for (let i = 0; i < 150; i++) outbox.send(String(i), String(i), true);
		outbox.send('replacement', '0', true);
		socket.bufferedAmount = 0;
		vi.advanceTimersByTime(50);
		expect(socket.send).toHaveBeenCalledTimes(128);
		expect(socket.send).toHaveBeenNthCalledWith(1, 'replacement');
	});

	it('disconnects on reliable-message overflow and discards retained progress', () => {
		vi.useFakeTimers();
		const { socket, outbox } = client();
		outbox.send('old', 'one', true);
		socket.bufferedAmount = 16 * 1024 * 1024;
		outbox.send('completed', 'one');
		expect(socket.terminate).toHaveBeenCalledOnce();
		socket.bufferedAmount = 0;
		vi.advanceTimersByTime(100);
		expect(socket.send).not.toHaveBeenCalled();
	});
});
