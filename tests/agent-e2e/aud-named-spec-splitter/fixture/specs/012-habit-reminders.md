# 012 — Habit reminders

**Purpose:** People who track habits get reminded at the right moment, can act on the reminder without opening the app, and are not nagged when they do not want to be.

**Why it matters:** Most habits in the app are abandoned in the first two weeks, and the exit survey says the top reason is "I forgot". A reminder that is easy to set, easy to act on and easy to silence is the single biggest retention lever we have.

## Behaviour

### Setting a reminder

On a habit's detail screen the user taps "Remind me" and picks one or more times of day and the days of the week. The picker is a Jetpack Compose `TimePickerDialog` wrapped in our `ReminderSheet` composable. A habit can have up to five reminder times. The chosen times show under the habit name ("Reminds you at 07:30 and 21:00, weekdays").

Reminders are stored in the `reminders` table (Room, `ReminderEntity` via `HabitDao`) and scheduled with WorkManager: one `PeriodicWorkRequest` per reminder time, tagged `reminder-<habitId>-<slot>`, rescheduled by `ReminderScheduler.rescheduleAll()` on boot and after a time-zone change.

```kotlin
@Entity(tableName = "reminders")
data class ReminderEntity(
    @PrimaryKey val id: Long,
    val habitId: Long,
    val minuteOfDay: Int,
    val daysMask: Int,
)
```

### The reminder notification

At the chosen time the user gets a notification with the habit's name and today's streak ("Stretch — day 6"). From the notification itself the user can mark the habit done, or snooze it for 30 minutes. Marking it done updates the streak without opening the app. Tapping the notification body opens the habit.

The notification is posted on the `habit_reminders` channel created by `NotificationChannelFactory`; the done and snooze buttons are `PendingIntent`s handled by `ReminderActionReceiver` (`app/src/main/java/com/example/habits/reminders/ReminderActionReceiver.kt`), which writes through the repository and calls `NotificationManagerCompat.cancel()`.

### Quiet hours

The user sets quiet hours once in Settings (default 22:00 to 07:00). A reminder that falls inside quiet hours is held and delivered when quiet hours end, bundled into one notification if several were held ("3 habits waiting"). Quiet hours are kept in DataStore (`quiet_start`, `quiet_end` as minutes of day) and checked inside `ReminderWorker.doWork()` before posting.

### Weekly digest

Every Sunday evening the user gets one summary notification: how many habits they completed that week and their best streak. The digest can be turned off in Settings. It is a separate `PeriodicWorkRequest` (7 days, flex 1 hour) injected with Hilt (`@HiltWorker DigestWorker`).

## Acceptance criteria

- Tapping "Remind me" on a habit and choosing 07:30 on weekdays shows "Reminds you at 07:30, weekdays" under the habit name.
- At 07:30 on a Tuesday the user gets a notification naming the habit and showing today's streak.
- Tapping "Done" on the notification marks the habit done; opening the app afterwards shows the updated streak.
- Tapping "Snooze" brings the same notification back 30 minutes later.
- A reminder set for 23:00 with quiet hours 22:00 to 07:00 arrives at 07:00, bundled with any others held overnight.
- On Sunday evening the user gets one digest notification; with the digest turned off, none arrives.
- `ReminderScheduler.rescheduleAll()` is covered by an instrumented test using `WorkManagerTestInitHelper`.

## Edge cases

- The user changes time zone while travelling: reminders fire at the chosen local time in the new zone.
- The phone was off at reminder time: when it comes back on, the user gets the missed reminder once, not a burst.
- The user deletes a habit that has reminders: no further notifications arrive for it.
- The user turns notifications off for the app at the system level: the habit screen says reminders are blocked and offers a way to fix it.

## Out of scope

- Location-based reminders.
- Reminders shared between people.
