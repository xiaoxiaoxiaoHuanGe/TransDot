import '../src-tauri/src/inject.js'
import { createRoot } from 'react-dom/client'
import { Desktop } from './Desktop'
import './desktop.css'

createRoot(document.getElementById('root')!).render(<Desktop />)
