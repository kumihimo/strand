import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import './index.css';
import './layout.css';
import { applyStoredTheme } from './useTheme.ts';

applyStoredTheme();

createRoot(document.getElementById('root')!).render(<App />);
