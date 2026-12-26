import { useEscape } from '../lib/escape'

/** Просмотр картинки поверх окна: Esc или клик по оверлею закрывают. */
export function Lightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }): React.JSX.Element {
  useEscape(onClose)

  return (
    <div
      className="lightbox-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <img className="lightbox-image" src={src} alt={alt} />
    </div>
  )
}
