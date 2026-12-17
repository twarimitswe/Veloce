import { expect, it } from 'vitest';
import { StreamConcurrency } from '../src/lib/server/streamWorkers';

it('keeps faster limits, rejects a plateau, and checks fewer workers as conditions change', () => {
	const tuning = new StreamConcurrency();
	const measure = (at: number, workers: number, bytes: number) => {
		tuning.observe(at * 1000, 0, workers, true);
		tuning.observe((at + 8) * 1000, bytes, workers, true);
		return tuning.limit;
	};
	expect(measure(0, 1, 800)).toBe(2);
	expect(measure(9, 2, 1400)).toBe(2);
	expect(measure(18, 2, 1400)).toBe(3);
	expect(measure(27, 3, 1450)).toBe(2);
	expect(measure(36, 2, 2000)).toBe(2);
	expect(measure(90, 2, 1400)).toBe(1);
	expect(measure(99, 1, 1380)).toBe(1);
	expect(measure(108, 1, 1380)).toBe(2);
	tuning.throttle(117_000);
	expect(tuning.limit).toBe(1);
	expect(measure(118, 1, 1400)).toBe(1);
	expect(measure(148, 1, 1400)).toBe(2);
	tuning.idle();
	expect(tuning.limit).toBe(1);
});
