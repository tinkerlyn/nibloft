/** The comment notifications that an app from before the one inbox kept, and what it queued to mark one as read. */
export async function oldActivity(replica) {
  return (await replica.read("SELECT frame FROM personal_frames WHERE kind = 'notification' ORDER BY id")).map(({ frame }) => JSON.parse(frame));
}

export async function queueOldRead(engine, item) {
  const { context } = await engine.readInbox();
  return engine.enqueue(
    { type: "notification.read", payload: { id: item.id }, base: { read: item.target.fields.read.revision }, dependsOn: [] },
    { personal: { pageId: item.pageId, authorName: "" } },
    { ...context, target: item.target },
  );
}
