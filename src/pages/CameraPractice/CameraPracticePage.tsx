import { CameraWritingStudio } from '../../components/writing/CameraWritingStudio';
import { usePageSeo } from '../../hooks/usePageSeo';

export default function CameraPracticePage() {
  usePageSeo({
    title: 'Escritura con Cámara · Hiragana y Katakana',
    description:
      'Practica Hiragana y Katakana a mano en papel o tapete Shodō usando tu cámara web directamente en el navegador.',
    canonicalPath: '/escritura',
  });

  return (
    <div className="w-full">
      <CameraWritingStudio />
    </div>
  );
}
