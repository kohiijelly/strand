import React from 'react';
import ReactDOM from 'react-dom/client';

import App from './App';
import './index.css';
import { installKeyboardController } from './state/keyboardController';

// Install the live DJ keyboard controller before React mounts so the listeners
// are live the moment the page becomes interactive.
installKeyboardController();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
