import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';

import { Button } from '../../../shared/view/ui';
import ImageCropStage from '../../image-tools/ImageCropStage';
import ImageToolsButtons from '../../image-tools/ImageToolsButtons';
import { useImageTools } from '../../image-tools/useImageTools';
import { authenticatedFetch } from '../../../utils/api';
import { useImageOverlayRegistration } from '../../../stores/imageOverlayStore';
import type { FileTreeImageSelection } from '../types/types';

type ImageViewerProps = {
  file: FileTreeImageSelection;
  onClose: () => void;
};

export default function ImageViewer({ file, onClose }: ImageViewerProps) {
  const { t } = useTranslation('codeEditor');
  const imagePath = `/api/projects/${file.projectId}/files/content?path=${encodeURIComponent(file.path)}`;
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const tools = useImageTools(imageUrl, file.name);
  useImageOverlayRegistration();

  useEffect(() => {
    let objectUrl: string | null = null;
    const controller = new AbortController();

    const loadImage = async () => {
      try {
        setLoading(true);
        setError(null);
        setImageUrl(null);

        const response = await authenticatedFetch(imagePath, {
          signal: controller.signal,
        });

        if (!response.ok) {
          throw new Error(`Request failed with status ${response.status}`);
        }

        const blob = await response.blob();
        objectUrl = URL.createObjectURL(blob);
        setImageUrl(objectUrl);
      } catch (loadError: unknown) {
        if (loadError instanceof Error && loadError.name === 'AbortError') {
          return;
        }
        console.error('Error loading image:', loadError);
        setError('Unable to load image');
      } finally {
        setLoading(false);
      }
    };

    loadImage();

    return () => {
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [imagePath]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-50">
      <div className="mx-4 max-h-[90vh] w-full max-w-4xl overflow-hidden rounded-lg bg-card shadow-xl">
        <div className="flex items-center justify-between border-b p-4">
          <h3 className="min-w-0 truncate text-lg font-semibold text-foreground">{file.name}</h3>
          <div className="flex shrink-0 items-center gap-0.5">
            <ImageToolsButtons tools={tools} />
            <Button variant="ghost" size="sm" onClick={onClose} className="h-8 w-8 p-0" aria-label={t('imageTools.close')}>
              <X className="h-4 w-4" aria-hidden="true" />
            </Button>
          </div>
        </div>

        <div className="flex min-h-[400px] items-center justify-center bg-muted p-4">
          {loading && (
            <div className="text-center text-muted-foreground">
              <p>{t('imageViewer.loading')}</p>
            </div>
          )}
          {!loading && imageUrl && (
            <ImageCropStage
              tools={tools}
              src={imageUrl}
              alt={file.name}
              className="w-full gap-3"
              imageAreaClassName="h-[60vh] w-full"
              imgClassName="max-h-[60vh] max-w-full rounded-lg object-contain shadow-md"
            />
          )}
          {!loading && !imageUrl && (
            <div className="text-center text-muted-foreground">
              <p>{error || 'Unable to load image'}</p>
              <p className="mt-2 break-all text-sm">{file.path}</p>
            </div>
          )}
        </div>

        <div className="border-t bg-muted p-4">
          <p className="text-sm text-muted-foreground">{file.path}</p>
        </div>
      </div>
    </div>
  );
}
