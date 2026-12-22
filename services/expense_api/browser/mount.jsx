import React from 'react';
import { createRoot } from 'react-dom/client';
import App from '../../../src/App.real.jsx';
import '../../../src/index.css';

createRoot(document.getElementById('root')).render(<App />);
