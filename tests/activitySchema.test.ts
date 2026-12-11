import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  activityQuerySchema,
  createActivitySchema,
  updateActivitySchema,
} from '../src/schemas/activitySchema';

const validActivity = {
  name: 'Workshop',
  isPeriodic: true,
  dayOfWeek: 'tuesday',
  startTime: '09:00:00',
  endTime: '10:00:00',
  startDate: null,
  endDate: null,
};

for (const [operation, schema, fields] of [
  ['create', createActivitySchema, validActivity],
  ['update', updateActivitySchema, {}],
] as const) {
  test(`${operation} accepts an activity name of exactly 40 characters unchanged`, () => {
    const name = 'A'.repeat(40);
    assert.equal(schema.parse({ ...fields, name }).name, name);
  });

  test(`${operation} rejects 41 characters with a field-level validation message`, () => {
    const result = schema.safeParse({ ...fields, name: 'A'.repeat(41) });
    assert.equal(result.success, false);
    assert.deepEqual(
      result.error.issues.map(({ path, message }) => ({ path, message })),
      [{ path: ['name'], message: 'Activity name must be 40 characters or fewer.' }]
    );
  });

  test(`${operation} still rejects an explicitly empty name`, () => {
    const result = schema.safeParse({ ...fields, name: '' });
    assert.equal(result.success, false);
    assert.equal(result.error.issues[0].message, 'Activity name is required');
  });

  test(`${operation} counts UTF-16 code units consistently with the frontend`, () => {
    const name = '😀'.repeat(20);
    assert.equal(schema.parse({ ...fields, name }).name, name);
    assert.equal(schema.safeParse({ ...fields, name: `${name}A` }).success, false);
  });
}

test('creation still requires a name', () => {
  const { name: _name, ...fields } = validActivity;
  assert.equal(createActivitySchema.safeParse(fields).success, false);
});

test('partial updates omit the name without inserting or changing it', () => {
  assert.deepEqual(updateActivitySchema.parse({ description: 'Updated description' }), {
    description: 'Updated description',
  });
  assert.deepEqual(updateActivitySchema.parse({}), {});
});

test('an update that still carries image: null is accepted and the key is dropped', () => {
  assert.deepEqual(updateActivitySchema.parse({ name: 'Youth hackathon', image: null }), {
    name: 'Youth hackathon',
  });
});

test('create makes an activity active unless isActive is false (#92)', () => {
  assert.equal(createActivitySchema.parse(validActivity).isActive, true);
  assert.equal(createActivitySchema.parse({ ...validActivity, isActive: false }).isActive, false);
});

test('update leaves isActive out unless it is given, and takes only a boolean (#92)', () => {
  assert.equal('isActive' in updateActivitySchema.parse({ name: 'Workshop' }), false);
  assert.equal(updateActivitySchema.parse({ isActive: false }).isActive, false);
  assert.equal(updateActivitySchema.safeParse({ isActive: 'false' }).success, false);
});

test('create makes an activity refuse visitors unless acceptsVisitors is true (#56)', () => {
  assert.equal(createActivitySchema.parse(validActivity).acceptsVisitors, false);
  assert.equal(
    createActivitySchema.parse({ ...validActivity, acceptsVisitors: true }).acceptsVisitors,
    true
  );
});

test('update leaves acceptsVisitors out unless it is given, and takes only a boolean (#56)', () => {
  assert.equal('acceptsVisitors' in updateActivitySchema.parse({ name: 'Workshop' }), false);
  assert.equal(updateActivitySchema.parse({ acceptsVisitors: true }).acceptsVisitors, true);
  assert.equal(updateActivitySchema.safeParse({ acceptsVisitors: 'true' }).success, false);
});

test('the list query reads the filters and rejects unknown values', () => {
  const query = activityQuerySchema.parse({
    isPeriodic: 'false',
    dayOfWeek: 'monday',
    period: 'upcoming',
  });
  assert.equal(query.isPeriodic, false);
  assert.equal(query.dayOfWeek, 'monday');
  assert.equal(query.period, 'upcoming');

  const empty = activityQuerySchema.parse({});
  assert.equal(empty.isPeriodic, undefined);
  assert.equal(empty.dayOfWeek, undefined);
  assert.equal(empty.period, undefined);

  assert.equal(activityQuerySchema.safeParse({ dayOfWeek: 'sunday' }).success, false);
  assert.equal(activityQuerySchema.safeParse({ period: 'soon' }).success, false);
});
