import { EventEmitter } from 'node:events';

class ActivityEventEmitter extends EventEmitter {
  private static instance: ActivityEventEmitter;

  private constructor() {
    super();
  }

  public static getInstance(): ActivityEventEmitter {
    if (!ActivityEventEmitter.instance) {
      ActivityEventEmitter.instance = new ActivityEventEmitter();
    }
    return ActivityEventEmitter.instance;
  }

  public emitActivity(activity: unknown): void {
    this.emit('new-activity', activity);
  }

  public onActivity(callback: (activity: unknown) => void): void {
    this.on('new-activity', callback);
  }

  public removeActivityListener(callback: (activity: unknown) => void): void {
    this.removeListener('new-activity', callback);
  }

  /** An activity changed: its fields, or its active status (#92). */
  public emitActivityUpdated(activity: unknown): void {
    this.emit('activity-updated', activity);
  }

  public onActivityUpdated(callback: (activity: unknown) => void): void {
    this.on('activity-updated', callback);
  }

  public removeActivityUpdatedListener(callback: (activity: unknown) => void): void {
    this.removeListener('activity-updated', callback);
  }
}

class CheckinEventEmitter extends EventEmitter {
  private static instance: CheckinEventEmitter;

  private constructor() {
    super();
  }

  public static getInstance(): CheckinEventEmitter {
    if (!CheckinEventEmitter.instance) {
      CheckinEventEmitter.instance = new CheckinEventEmitter();
    }
    return CheckinEventEmitter.instance;
  }

  public emitCheckin(checkin: unknown): void {
    this.emit('new-checkin', checkin);
  }

  public onCheckin(callback: (checkin: unknown) => void): void {
    this.on('new-checkin', callback);
  }

  public removeCheckinListener(callback: (checkin: unknown) => void): void {
    this.removeListener('new-checkin', callback);
  }
}

class ScheduleEventEmitter extends EventEmitter {
  private static instance: ScheduleEventEmitter;

  private constructor() {
    super();
  }

  public static getInstance(): ScheduleEventEmitter {
    if (!ScheduleEventEmitter.instance) {
      ScheduleEventEmitter.instance = new ScheduleEventEmitter();
    }
    return ScheduleEventEmitter.instance;
  }

  public emitSchedule(): void {
    this.emit('schedule-updated');
  }

  public onSchedule(callback: () => void): void {
    this.on('schedule-updated', callback);
  }

  public removeScheduleListener(callback: () => void): void {
    this.removeListener('schedule-updated', callback);
  }
}

export default {
  checkinEmitter: CheckinEventEmitter.getInstance(),
  activityEmitter: ActivityEventEmitter.getInstance(),
  scheduleEmitter: ScheduleEventEmitter.getInstance(),
};
