# Herdr Task radar

We chose layout A from prototype/herdr-radar (2723976). A single scope keeps all Specs visible while a persistent inspector shows one Task. Use the existing poller pane. Keep one-shot polling and redirected loops usable as plain text.

Draw one point per Task. Group Tasks by Spec, then position waiting, implementing, reviewing, published and merged Tasks on progressively smaller rings. Keep blocked points on their last observed ring and pulse them red. Arrow keys select a Task by stable key. Enter focuses its existing workspace. In narrow panes put the inspector below the scope.

Run the existing poll separately so synchronous Git commands cannot stall animation. Read atomic state snapshots independently of polling, keep the last good snapshot on read errors and show failures in the pane. Never write state from the display. Restore the terminal on exit.

Verify lifecycle placement, collisions, resize, selection, workspace focus and cleanup with renderer tests and an isolated terminal session.
