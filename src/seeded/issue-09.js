export function summarizeTasks(tasks) {
  const completed = tasks.filter((task) => task.done).length;
  const result = tasks.length === 0 ? "No tasks" : `${completed}/${tasks.length} tasks complete`;
  return result;
}
