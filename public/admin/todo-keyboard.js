// Reine Berechnung der Tastatur-Navigation für Todo-Karten (ohne DOM).
export function computeTodoKeyboardMove({ lists, todos, todo, key }) {
  const sameList = todos
    .filter((item) => item.status === todo.status)
    .sort((a, b) => Number(a.position || 0) - Number(b.position || 0));
  if (key === "ArrowLeft" || key === "ArrowRight") {
    const index = lists.findIndex((list) => list.id === todo.status);
    const nextIndex = index + (key === "ArrowRight" ? 1 : -1);
    if (index < 0 || nextIndex < 0 || nextIndex >= lists.length) {
      return {
        ok: false,
        message: key === "ArrowRight" ? "Keine Liste rechts vorhanden." : "Keine Liste links vorhanden.",
      };
    }
    const targetListId = lists[nextIndex].id;
    const targetCount = todos.filter((item) => item.status === targetListId).length;
    return {
      ok: true,
      targetListId,
      targetPosition: Math.min(Number(todo.position || 0), targetCount),
    };
  }
  const index = sameList.findIndex((item) => item.id === todo.id);
  const nextIndex = index + (key === "ArrowDown" ? 1 : -1);
  if (index < 0 || nextIndex < 0 || nextIndex >= sameList.length) {
    return {
      ok: false,
      message: key === "ArrowDown" ? "Karte ist bereits ganz unten." : "Karte ist bereits ganz oben.",
    };
  }
  return { ok: true, targetListId: todo.status, targetPosition: nextIndex };
}
