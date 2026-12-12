/// Acquire the fallible writer before creating a child that would need cleanup.
pub(crate) fn writer_before_spawn<W, C, E>(
    writer: impl FnOnce() -> Result<W, E>,
    spawn: impl FnOnce() -> Result<C, E>,
) -> Result<(W, C), E> {
    let writer = writer()?;
    let child = spawn()?;
    Ok((writer, child))
}

#[cfg(test)]
mod tests {
    use super::writer_before_spawn;
    use std::cell::{Cell, RefCell};

    #[test]
    fn writer_failure_never_starts_the_child() {
        let spawned = Cell::new(false);
        let result = writer_before_spawn(
            || Err::<(), _>("writer unavailable"),
            || {
                spawned.set(true);
                Ok(())
            },
        );
        assert_eq!(result, Err("writer unavailable"));
        assert!(!spawned.get());
    }

    #[test]
    fn successful_spawn_follows_writer_acquisition() {
        let events = RefCell::new(Vec::new());
        let result = writer_before_spawn(
            || {
                events.borrow_mut().push("writer");
                Ok::<_, ()>(1)
            },
            || {
                events.borrow_mut().push("spawn");
                Ok::<_, ()>(2)
            },
        );
        assert_eq!(result, Ok((1, 2)));
        assert_eq!(*events.borrow(), ["writer", "spawn"]);
    }
}
