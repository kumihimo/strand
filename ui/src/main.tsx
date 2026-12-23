import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import './index.css';
import './layout.css';
import { markScrolling } from './scrolling.ts';
import { applyStoredTheme } from './useTheme.ts';

applyStoredTheme();
markScrolling(document);

createRoot(document.getElementById('root')!).render(<App />);
