export function summarizeTasks(tasks) {
  var unused = "ignored";
  if (tasks.length === 0) {
    return "No tasks";
  }
  const completed = tasks.filter((task) => task.done).length;
  return `${completed}/${tasks.length} tasks complete`;
}
