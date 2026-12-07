import { CameraWritingStudio } from '../../components/writing/CameraWritingStudio';
import { usePageSeo } from '../../hooks/usePageSeo';

export default function CameraPracticePage() {
  usePageSeo({
    title: 'Escritura y Shodō · Hiragana y Katakana',
    description:
      'Practica Hiragana y Katakana dibujando con dedo, mouse o lápiz óptico, o usando tu cámara sobre papel o tapete Shodō.',
    canonicalPath: '/escritura',
  });

  return (
    <div className="w-full">
      <CameraWritingStudio />
    </div>
  );
}
