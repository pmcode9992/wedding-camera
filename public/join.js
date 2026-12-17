const form = document.getElementById('join');
form.onsubmit = async event => {
  event.preventDefault();
  const button = form.querySelector('button');
  button.disabled = true;
  const notice = document.getElementById('notice');
  notice.textContent = '';
  try {
    const response = await fetch('/api/join', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: document.getElementById('name').value.trim(),
        pin: document.getElementById('pin').value,
      }),
      signal: AbortSignal.timeout(15000),
    });
    const result = await response.json();
    if (response.ok && result.joined) location.replace('/');
    else notice.textContent = result.error || 'Could not join. Please reload.';
  } catch {
    notice.textContent = 'Check your connection and try again.';
  } finally {
    button.disabled = false;
  }
};
