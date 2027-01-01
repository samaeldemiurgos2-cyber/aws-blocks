// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import { isBlocksError } from '@aws-cdk-blocks/core';
import { CronJob, CronJobErrors } from './index.mock.js';

const fakeScope = {
	_id: 'test',
	_children: [] as any[],
	addChild(c: any) {
		this._children.push(c);
	},
	get fullId() {
		return 'test';
	},
} as any;

describe('CronJob mock – time zone schedules', () => {
	test('reuses the formatter while searching for the next weekly occurrence', (t) => {
		t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-01-05T00:01:00Z') });
		const formatters = t.mock.method(Intl, 'DateTimeFormat');
		const fired: string[] = [];
		new CronJob(fakeScope, 'weekly-tokyo', {
			schedule: 'cron(0 9 ? * MON *)',
			timezone: 'Asia/Tokyo',
			handler: async (event) => {
				fired.push(event.scheduledTime);
			},
		});

		const next = Date.parse('2026-01-12T00:00:00Z');
		assert.strictEqual(formatters.mock.calls.filter(({ arguments: [, options] }) => options?.weekday).length, 1);
		t.mock.timers.tick(next - Date.now() - 1);
		assert.deepStrictEqual(fired, []);
		t.mock.timers.tick(1);
		assert.deepStrictEqual(fired, ['2026-01-12T00:00:00Z']);
	});

	test('uses the configured time zone for each job', (t) => {
		t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-01-05T00:01:00Z') });
		const fired: string[] = [];
		for (const [id, timezone] of [['tokyo', 'Asia/Tokyo'], ['kolkata', 'Asia/Kolkata']]) {
			new CronJob(fakeScope, id, {
				schedule: 'cron(0 9 * * ? *)',
				timezone,
				handler: async (event) => {
					fired.push(`${id}: ${event.scheduledTime}`);
				},
			});
		}

		t.mock.timers.tick(Date.parse('2026-01-05T03:30:00Z') - Date.now());
		assert.deepStrictEqual(fired, ['kolkata: 2026-01-05T03:30:00Z']);
		t.mock.timers.tick(Date.parse('2026-01-06T00:00:00Z') - Date.now());
		assert.deepStrictEqual(fired, ['kolkata: 2026-01-05T03:30:00Z', 'tokyo: 2026-01-06T00:00:00Z']);
	});
});

describe('CronJob mock – schedules far in the future', () => {
	beforeEach(() => {
		mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-03-01T00:00:00Z') });
	});

	afterEach(() => {
		mock.timers.reset();
	});

	test('a leap-day schedule fires on the next leap day, not an hour later', () => {
		const fired: string[] = [];
		new CronJob(fakeScope, 'leap-day', {
			schedule: 'cron(0 0 29 2 ? *)',
			handler: async (event) => {
				fired.push(event.scheduledTime);
			},
		});

		mock.timers.tick(2 * 3_600_000);
		assert.deepStrictEqual(fired, []);

		const until = new Date('2028-03-01T00:00:00Z').getTime();
		while (Date.now() < until) {
			mock.timers.tick(Math.min(3_600_000, until - Date.now()));
		}
		assert.deepStrictEqual(fired, ['2028-02-29T00:00:00Z']);
	});

	test('a yearly schedule more than 24.8 days away waits for its date', () => {
		const fired: string[] = [];
		new CronJob(fakeScope, 'yearly', {
			schedule: 'cron(0 0 1 1 ? *)',
			handler: async (event) => {
				fired.push(event.scheduledTime);
			},
		});

		const until = new Date('2027-01-02T00:00:00Z').getTime();
		while (Date.now() < until) {
			mock.timers.tick(Math.min(3_600_000, until - Date.now()));
		}
		assert.deepStrictEqual(fired, ['2027-01-01T00:00:00Z']);
	});
});

describe('CronJob mock – rate schedules longer than a timer allows', () => {
	afterEach(() => {
		mock.timers.reset();
		mock.restoreAll();
	});

	test('rate(30 days) never schedules a timer delay Node would clamp to 1 ms', () => {
		mock.method(console, 'log', () => {});
		const setTimeoutSpy = mock.method(globalThis, 'setTimeout');
		const setIntervalSpy = mock.method(globalThis, 'setInterval');
		new CronJob(fakeScope, 'monthly-rate', {
			schedule: 'rate(30 days)',
			handler: async () => {},
		});

		// Node treats a timer delay above 2^31-1 ms as 1 ms, so such a timer would fire every millisecond.
		const delays = [...setTimeoutSpy.mock.calls, ...setIntervalSpy.mock.calls].map((c) => Number(c.arguments[1]));
		assert.notDeepStrictEqual(delays, []);
		assert.ok(
			delays.every((d) => d <= 2_147_483_647),
			`timer delays: ${delays.join(', ')}`,
		);
	});

	test('rate(30 days) fires every 30 days', () => {
		mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-03-01T00:00:00Z') });
		mock.method(console, 'log', () => {});
		const fired: string[] = [];
		new CronJob(fakeScope, 'monthly-rate', {
			schedule: 'rate(30 days)',
			handler: async (event) => {
				fired.push(event.scheduledTime);
			},
		});

		const until = new Date('2026-05-01T00:00:00Z').getTime();
		while (Date.now() < until) {
			mock.timers.tick(Math.min(86_400_000, until - Date.now()));
		}
		assert.deepStrictEqual(fired, ['2026-03-31T00:00:00Z', '2026-04-30T00:00:00Z']);
	});

	test('a long-rate timer waits again if its final callback runs before the scheduled time', () => {
		mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-03-01T00:00:00Z') });
		mock.method(console, 'log', () => {});
		const timers = mock.method(globalThis, 'setTimeout');
		const fired: string[] = [];
		new CronJob(fakeScope, 'monthly-rate-early-wake', {
			schedule: 'rate(30 days)',
			handler: async (event) => {
				fired.push(event.scheduledTime);
			},
		});

		const firstDelay = 2_147_483_647;
		mock.timers.tick(firstDelay);
		const finalTimer = timers.mock.calls.at(-1);
		assert.ok(finalTimer);
		clearTimeout(finalTimer.result);
		mock.timers.tick(30 * 86_400_000 - firstDelay - 1);
		finalTimer.arguments[0]();
		assert.deepStrictEqual(fired, []);
		mock.timers.tick(1);
		assert.deepStrictEqual(fired, ['2026-03-31T00:00:00Z']);
	});

	test('rate(30 days) runs once after the clock jumps past several intervals, then resumes its cadence', () => {
		mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-03-01T00:00:00Z') });
		mock.method(console, 'log', () => {});
		const fired: string[] = [];
		new CronJob(fakeScope, 'monthly-rate-after-sleep', {
			schedule: 'rate(30 days)',
			handler: async (event) => {
				fired.push(event.scheduledTime);
			},
		});

		const beforeSleep = new Date('2026-03-30T00:00:00Z').getTime();
		while (Date.now() < beforeSleep) {
			mock.timers.tick(Math.min(86_400_000, beforeSleep - Date.now()));
		}
		assert.deepStrictEqual(fired, []);

		// One jump of 75 days passes the slots due on 03-31, 04-30 and 05-30. The one run reports
		// the latest of them, 05-30, as its scheduledTime.
		mock.timers.tick(75 * 86_400_000);
		assert.deepStrictEqual(fired, ['2026-05-30T00:00:00Z']);

		const until = new Date('2026-06-30T00:00:00Z').getTime();
		while (Date.now() < until) {
			mock.timers.tick(Math.min(86_400_000, until - Date.now()));
		}
		assert.deepStrictEqual(fired, ['2026-05-30T00:00:00Z', '2026-06-29T00:00:00Z']);
	});
});

describe('CronJob mock – scheduledTime is the schedule slot', () => {
	beforeEach(() => {
		mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date('2026-03-01T00:00:00Z') });
		mock.method(console, 'log', () => {});
	});

	afterEach(() => {
		mock.timers.reset();
		mock.restoreAll();
	});

	test('a cron schedule reports the slot, not the moment a late timer fired', () => {
		const fired: string[] = [];
		new CronJob(fakeScope, 'every-ten', {
			schedule: 'cron(0/10 * * * ? *)',
			handler: async (event) => {
				fired.push(event.scheduledTime);
			},
		});

		// The timer runs 1.5 s after the 00:10 slot, more than the milliseconds the format
		// drops, so only an event that carries the slot passes.
		mock.timers.tick(10 * 60_000 + 1_500);
		assert.deepStrictEqual(fired, ['2026-03-01T00:10:00Z']);
	});

	test('a rate schedule reports each slot, not the moment a late timer fired', () => {
		const fired: string[] = [];
		new CronJob(fakeScope, 'every-five', {
			schedule: 'rate(5 minutes)',
			handler: async (event) => {
				fired.push(event.scheduledTime);
			},
		});

		// As above, the first timer runs 1.5 s late so the test checks the slot, not the format.
		mock.timers.tick(5 * 60_000 + 1_500);
		mock.timers.tick(5 * 60_000);
		assert.deepStrictEqual(fired, ['2026-03-01T00:05:00Z', '2026-03-01T00:10:00Z']);
	});

	test('a rate schedule reports the latest due slot after the machine wakes from sleep', () => {
		// During a suspend the wall clock moves on but setInterval's monotonic clock does not. The
		// mocked timers stand in for the monotonic clock and a stubbed Date.now for the wall clock.
		// (mock.timers.setTime would leave the interval's due times behind and replay every one.)
		mock.timers.reset();
		mock.timers.enable({ apis: ['setInterval'] });
		let wallMs = Date.parse('2026-03-01T00:00:00Z');
		mock.method(Date, 'now', () => wallMs);
		const fired: string[] = [];
		new CronJob(fakeScope, 'every-five-after-sleep', {
			schedule: 'rate(5 minutes)',
			handler: async (event) => {
				fired.push(event.scheduledTime);
			},
		});

		wallMs += 5 * 60_000;
		mock.timers.tick(5 * 60_000);
		// One hour asleep: the wall clock gains an hour more than the interval saw.
		wallMs += 3_600_000 + 5 * 60_000;
		mock.timers.tick(5 * 60_000);
		wallMs += 5 * 60_000;
		mock.timers.tick(5 * 60_000);
		assert.deepStrictEqual(fired, ['2026-03-01T00:05:00Z', '2026-03-01T01:10:00Z', '2026-03-01T01:15:00Z']);
	});
});

describe('CronJob mock – timers that fire early', () => {
	beforeEach(() => {
		mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-03-01T00:00:00Z') });
		const onTime = globalThis.setTimeout;
		mock.method(globalThis, 'setTimeout', (callback: () => void, delayMs: number) => onTime(callback, delayMs - 1));
		mock.method(console, 'log', () => {});
	});

	afterEach(() => {
		mock.restoreAll();
		mock.timers.reset();
	});

	test('a cron schedule runs each slot once when its timer fires early', () => {
		const fired: string[] = [];
		new CronJob(fakeScope, 'every-minute', {
			schedule: 'cron(* * * * ? *)',
			handler: async (event) => {
				fired.push(event.scheduledTime);
			},
		});

		mock.timers.tick(59_999);
		mock.timers.tick(1_000);
		mock.timers.tick(59_000);
		assert.deepStrictEqual(fired, ['2026-03-01T00:01:00Z', '2026-03-01T00:02:00Z']);
	});
});

describe('CronJob mock – schedules that cannot match', () => {
	beforeEach(() => {
		mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-03-01T00:00:00Z') });
	});

	afterEach(() => {
		mock.timers.reset();
		mock.restoreAll();
	});

	test('a schedule with no real date is rejected, as at synth', () => {
		mock.method(console, 'log', () => {});
		assert.throws(
			() =>
				new CronJob(fakeScope, 'feb-30', {
					schedule: 'cron(0 0 30 2 ? *)',
					handler: async () => {},
				}),
			(e: unknown) => isBlocksError(e, CronJobErrors.InvalidSchedule),
		);
	});

	test('a leap-day schedule only logs that it is checking again later', () => {
		const warn = mock.method(console, 'warn', () => {});
		mock.method(console, 'log', () => {});
		new CronJob(fakeScope, 'leap-day', {
			schedule: 'cron(0 0 29 2 ? *)',
			handler: async () => {},
		});

		assert.strictEqual(warn.mock.callCount(), 0);
	});
});

describe('CronJob mock – daylight saving time', () => {
	afterEach(() => {
		mock.timers.reset();
	});

	/** Runs a cron schedule in `timezone` from `start` for `hours` hours; returns the fire times. */
	function firesDuring(schedule: string, timezone: string, start: string, hours: number): string[] {
		mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date(start) });
		const fired: string[] = [];
		new CronJob(fakeScope, 'dst', {
			schedule,
			timezone,
			handler: async (event) => {
				fired.push(event.scheduledTime);
			},
		});
		for (let i = 0; i < hours * 60; i++) mock.timers.tick(60_000);
		return fired;
	}

	test('a time that repeats when clocks go back runs once, at the second occurrence', () => {
		// 2026-11-01 in New York: 01:30 EDT (05:30Z) and 01:30 EST (06:30Z).
		const fired = firesDuring('cron(30 1 * * ? *)', 'America/New_York', '2026-11-01T05:29:00Z', 3);
		assert.deepStrictEqual(fired, ['2026-11-01T06:30:00Z']);
	});

	test('times around the repeated hour are not affected', () => {
		const fired = firesDuring('cron(30 0,2 * * ? *)', 'America/New_York', '2026-11-01T03:00:00Z', 8);
		assert.deepStrictEqual(fired, ['2026-11-01T04:30:00Z', '2026-11-01T07:30:00Z']);
	});

	test('a time that does not exist when clocks go forward is skipped', () => {
		// 2026-03-08 in New York: 02:30 does not exist.
		const fired = firesDuring('cron(30 2 * * ? *)', 'America/New_York', '2026-03-08T06:00:00Z', 6);
		assert.deepStrictEqual(fired, []);
	});

	test('a schedule in UTC is unaffected', () => {
		const fired = firesDuring('cron(30 1 * * ? *)', 'UTC', '2026-11-01T00:00:00Z', 3);
		assert.deepStrictEqual(fired, ['2026-11-01T01:30:00Z']);
	});

	test('a repeated half-hour shift runs once (Lord Howe)', () => {
		// 2026-04-05 in Lord Howe: at 02:00 local clocks go back to 01:30, so 01:45 happens at 14:45Z and again at 15:15Z.
		const fired = firesDuring('cron(45 1 * * ? *)', 'Australia/Lord_Howe', '2026-04-04T14:00:00Z', 3);
		assert.deepStrictEqual(fired, ['2026-04-04T15:15:00Z']);
	});

	test('a UTC schedule never goes back to a past slot during the host\'s repeated hour', (t) => {
		const originalTimezone = process.env.TZ;
		t.after(() => {
			if (originalTimezone === undefined) delete process.env.TZ;
			else process.env.TZ = originalTimezone;
		});
		process.env.TZ = 'America/New_York';
		// Start in the second 01:05 in New York, after the clocks went back.
		mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-11-01T06:05:00Z') });
		const fired: string[] = [];
		new CronJob(fakeScope, 'host-dst', {
			schedule: 'cron(0/15 * * * ? *)',
			timezone: 'UTC',
			handler: async ({ scheduledTime }) => {
				fired.push(scheduledTime);
			},
		});
		mock.timers.tick(10 * 60_000 - 1);
		assert.deepStrictEqual(fired, []);
		mock.timers.tick(1);
		assert.deepStrictEqual(fired, ['2026-11-01T06:15:00Z']);
		mock.timers.tick(1000);
		assert.deepStrictEqual(fired, ['2026-11-01T06:15:00Z']);
	});
});
