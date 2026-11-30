const form = document.querySelector('form');
const tokenInput = document.querySelector('#token');
const button = document.querySelector('button');
const status = document.querySelector('#status');

function currentPosition() {
  return new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(resolve, reject, {
    enableHighAccuracy: true,
    maximumAge: 0,
    timeout: 20_000,
  }));
}

const locationErrors = {
  1: 'Location access was denied. Allow location in Android and Chrome, then try again.',
  2: 'Your phone could not determine its location. Check that location is on and try again.',
  3: 'Getting a location took too long. Try again where your phone has a clear signal.',
};

if (!window.isSecureContext || !navigator.geolocation) {
  status.textContent = 'Open this page over trusted HTTPS in a browser with location support.';
} else {
  status.textContent = '';
  button.disabled = false;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    tokenInput.readOnly = true;
    try {
      status.textContent = 'Getting your location…';
      let position;
      try {
        position = await currentPosition();
      } catch (error) {
        status.textContent = locationErrors[error.code] ?? 'Could not get your location. Try again.';
        return;
      }

      const { latitude, longitude, accuracy } = position.coords;
      const title = `GPS: ${latitude.toFixed(5)}, ${longitude.toFixed(5)} (±${Math.ceil(accuracy)} m)`;
      status.textContent = 'Sending location…';
      const response = await fetch('/observation', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenInput.value}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ app: 'Phone', title }),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 202) {
        status.textContent = 'Jarvis accepted your location.';
      } else if (response.status === 401) {
        status.textContent = 'Jarvis rejected the intake token. Check it and try again.';
      } else {
        status.textContent = `Jarvis did not accept the location (HTTP ${response.status}).`;
      }
    } catch {
      status.textContent = 'Could not confirm delivery. Check your connection to Jarvis and try again.';
    } finally {
      tokenInput.readOnly = false;
      button.disabled = false;
    }
  });
}
