CREATE TABLE reserved_shell_descendants (
    workload_id TEXT NOT NULL REFERENCES workloads(id) ON DELETE CASCADE,
    pid INTEGER NOT NULL CHECK (pid > 0),
    start_token TEXT NOT NULL CHECK (length(start_token) > 0),
    boot_id TEXT NOT NULL CHECK (length(boot_id) > 0),
    PRIMARY KEY (workload_id, pid, start_token, boot_id)
) STRICT;
