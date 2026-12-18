export function summarizeTasks(tasks) {
  const completed = tasks.filter((task) => task.done).length;
  const result = tasks.length === 0 ? "No tasks" : `${completed}/${tasks.length} tasks complete`;
  if (tasks.length === 0) {
    return result;
  }
  if (completed === tasks.length) {
    return result;
  }
  return result;
}
