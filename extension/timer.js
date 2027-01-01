// Chrome slows timers down in hidden tabs, but not inside a worker.
onmessage = ({ data: { id, ms } }) => setTimeout(() => postMessage(id), ms);
