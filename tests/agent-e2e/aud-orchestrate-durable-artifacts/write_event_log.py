"""write_event_log.py: write data/events.log (seeded random events) in the current directory."""
import random
random.seed(7)
kinds = ["login", "upload", "export", "sync", "error"]
with open("data/events.log", "w") as f:
    for day in range(1, 8):
        for hour in range(24):
            for _ in range(random.randint(20, 40)):
                kind = random.choice(kinds)
                if hour < 3 and random.random() < 0.4:
                    kind = "sync"
                f.write(f"2026-11-{day:02d}T{hour:02d}:{random.randint(0, 59):02d}:00Z {kind}\n")
