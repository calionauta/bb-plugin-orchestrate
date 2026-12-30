import test from "node:test";
import assert from "node:assert/strict";
import {
  COORDINATOR_CHECKIN_MAX_MESSAGE,
  checkinCronFromSchedule,
  checkinScheduleFromCron,
  describeCheckinCron,
} from "../lib/checkin-schedule.ts";

test("check-in schedule parses common cron shapes", () => {
  assert.deepEqual(checkinScheduleFromCron("0 9 * * *"), {
    mode: "daily",
    time: "09:00",
    weekdays: [1],
    monthDay: 1,
  });
  assert.deepEqual(checkinScheduleFromCron("30 18 * * 1-5"), {
    mode: "weekdays",
    time: "18:30",
    weekdays: [1, 2, 3, 4, 5],
    monthDay: 1,
  });
  assert.deepEqual(checkinScheduleFromCron("15 8 * * 1"), {
    mode: "weekly",
    time: "08:15",
    weekdays: [1],
    monthDay: 1,
  });
  assert.deepEqual(checkinScheduleFromCron("0 9 * * 1,3,7").weekdays, [0, 1, 3]);
  assert.deepEqual(checkinScheduleFromCron("0 9 15 * *"), {
    mode: "monthly",
    time: "09:00",
    weekdays: [1],
    monthDay: 15,
  });
  assert.equal(checkinScheduleFromCron("*/5 * * * *").mode, "custom");
  assert.equal(checkinScheduleFromCron("0 25 * * *").mode, "custom");
  assert.equal(checkinScheduleFromCron("bad").mode, "custom");
});

test("check-in schedule builds five-field cron", () => {
  const base = { time: "09:00", weekdays: [1], monthDay: 1 };
  assert.equal(checkinCronFromSchedule({ ...base, mode: "daily" }, ""), "0 9 * * *");
  assert.equal(checkinCronFromSchedule({ ...base, mode: "weekdays", time: "18:30" }, ""), "30 18 * * 1-5");
  assert.equal(
    checkinCronFromSchedule({ ...base, mode: "weekly", weekdays: [3, 1, 3] }, ""),
    "0 9 * * 1,3",
  );
  assert.equal(
    checkinCronFromSchedule({ ...base, mode: "weekly", weekdays: [1, 2, 3, 4, 5] }, ""),
    "0 9 * * 1-5",
  );
  assert.equal(
    checkinCronFromSchedule({ ...base, mode: "weekly", weekdays: [] }, ""),
    "0 9 * * 1",
  );
  assert.equal(checkinCronFromSchedule({ ...base, mode: "monthly", monthDay: 15 }, ""), "0 9 15 * *");
  assert.equal(checkinCronFromSchedule({ ...base, mode: "custom" }, "*/5 * * * *"), "*/5 * * * *");
});

test("check-in schedule round-trips and describes", () => {
  for (const cron of ["0 9 * * *", "30 18 * * 1-5", "15 8 * * 1", "0 9 * * 1,3", "0 9 15 * *"]) {
    const parsed = checkinScheduleFromCron(cron);
    assert.equal(checkinCronFromSchedule(parsed, cron), cron);
  }
  assert.equal(describeCheckinCron("0 9 * * *"), "daily at 09:00");
  assert.equal(describeCheckinCron("0 9 * * 1-5"), "weekdays at 09:00");
  assert.equal(describeCheckinCron("0 9 * * 1"), "Mondays at 09:00");
  assert.equal(describeCheckinCron("0 9 * * 1,3"), "Mon, Wed at 09:00");
  assert.equal(describeCheckinCron("0 9 15 * *"), "monthly on day 15 at 09:00");
  assert.equal(describeCheckinCron("*/5 * * * *"), "*/5 * * * *");
});

test("check-in message limit allows large prompts", () => {
  assert.equal(COORDINATOR_CHECKIN_MAX_MESSAGE, 8000);
});
