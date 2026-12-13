CREATE TABLE automation_history_policy (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    days INTEGER NOT NULL CHECK (days BETWEEN 0 AND 3650)
);
INSERT INTO automation_history_policy(id, days) VALUES (1, 0);
