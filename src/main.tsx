import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './ui/App';
import '../styles/tokens.css';
import '../styles/app.css';

const host = document.getElementById('root');
if (!host) throw new Error('Missing #root mount point');

createRoot(host).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
