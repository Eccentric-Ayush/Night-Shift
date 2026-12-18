export function summarizeTasks(tasks) {
  const completed = tasks.filter((task) => task.done).length;
  const status = tasks.length === 0 ? "empty" : completed === tasks.length ? "complete" : "partial";
  if (tasks.length === 0) {
    return "No tasks";
  }
  return `${completed}/${tasks.length} tasks complete`;
}
