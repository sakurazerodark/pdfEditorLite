import { PDFDocument, PDFName, StandardFonts, rgb, BlendMode } from 'pdf-lib';

export const isOfflineExperimentMode = () => globalThis.window?.__PDF_OFFLINE_MODE__ === true;

export const markOfflineExperimentalVersion = (tab) => {
  if (!tab) return;
  tab.offlineExperimentalVersion = true;
  tab.offlineSourceDocumentId = tab.documentId || null;
};

export const hexToPdfRgb = (hex) => {
  if (!hex) return undefined;
  const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return result ? rgb(
    parseInt(result[1], 16) / 255,
    parseInt(result[2], 16) / 255,
    parseInt(result[3], 16) / 255
  ) : undefined;
};

export const createOfflineExportController = ({ pdfState, getCurrentTab }) => {
  const exportPdfOffline = async () => {
    const currentTab = getCurrentTab();
      console.log('[Export] Loading PDF into pdf-lib...');
      const pdfDoc = await PDFDocument.load(pdfState.currentPdfBytes, { ignoreEncryption: true });
      const pages = pdfDoc.getPages();
      
      console.log(`[Export] Applying ${pdfState.annotations.length} annotations...`);
      for (const ann of pdfState.annotations) {
        const page = pages[ann.pageNum - 1];
        const pdfjsPage = await pdfState.currentPdfDocument.getPage(ann.pageNum);
        const viewport = pdfjsPage.getViewport({ scale: 1.5 }); // Matches canvas scale
        
        if (ann.type === 'brush') {
          if (!ann.points || ann.points.length === 0) continue;
          
          const color = hexToPdfRgb(ann.color) || rgb(1, 0, 0);
          // Transform the thickness scale (approximate by horizontal scale)
          const thickness = (ann.size || 2) * (page.getSize().width / viewport.width);
          
          for (let i = 1; i < ann.points.length; i++) {
            const [x1, y1] = viewport.convertToPdfPoint(ann.points[i-1].x, ann.points[i-1].y);
            const [x2, y2] = viewport.convertToPdfPoint(ann.points[i].x, ann.points[i].y);
            page.drawLine({
              start: { x: x1, y: y1 },
              end: { x: x2, y: y2 },
              thickness: thickness,
              color: color,
            });
          }
          
        } else if (ann.type === 'highlight') {
          if (!ann.rect || ann.rect.length < 4) continue;
          const [x1, y1, x2, y2] = ann.rect;
          const color = hexToPdfRgb(ann.color) || rgb(1, 1, 0);
          
          const [pdfX1, pdfY1] = viewport.convertToPdfPoint(x1, y1); // top-left
          const [pdfX2, pdfY2] = viewport.convertToPdfPoint(x2, y2); // bottom-right
          
          page.drawRectangle({
            x: Math.min(pdfX1, pdfX2),
            y: Math.min(pdfY1, pdfY2), // pdfY starts from bottom
            width: Math.abs(pdfX2 - pdfX1),
            height: Math.abs(pdfY1 - pdfY2),
            color: color,
            opacity: 0.4,
            blendMode: BlendMode.Multiply, // Standard blending
          });
          
        } else if (ann.type === 'underline') {
          if (!ann.rect || ann.rect.length < 4) continue;
          const [x1, y1, x2, y2] = ann.rect;
          const color = hexToPdfRgb(ann.color) || rgb(0, 0, 1);
          
          const [pdfX1, pdfY] = viewport.convertToPdfPoint(x1, y2 + 2); // underline is slightly below the rect bottom
          const [pdfX2] = viewport.convertToPdfPoint(x2, y2 + 2);
          const thickness = (ann.size || 1.5) * (page.getSize().width / viewport.width);
          
          page.drawLine({
            start: { x: pdfX1, y: pdfY },
            end: { x: pdfX2, y: pdfY },
            thickness: thickness,
            color: color,
          });
        }
      }
      
      const form = pdfDoc.getForm();
      
      // Embed fonts for bold/italic support
      const fontNormal = await pdfDoc.embedFont(StandardFonts.Helvetica);
      const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
      const fontItalic = await pdfDoc.embedFont(StandardFonts.HelveticaOblique);
      const fontBoldItalic = await pdfDoc.embedFont(StandardFonts.HelveticaBoldOblique);
      
      for (const field of pdfState.formFieldsData) {
        let tf, cb;
        
        const applyFieldStyles = (fObj) => {
          try {
            const widgets = fObj.acroField.getWidgets();
            widgets.forEach(w => {
              const mk = w.getOrCreateAppearanceCharacteristics();
              if (field.hasBg && field.bgColor) {
                const c = hexToPdfRgb(field.bgColor);
                mk.setBackgroundColor([c.red, c.green, c.blue]);
              } else {
                mk.dict.delete(PDFName.of('BG'));
              }
              
              if (field.hasBorder && field.borderColor) {
                const c = hexToPdfRgb(field.borderColor);
                mk.setBorderColor([c.red, c.green, c.blue]);
                const bs = w.getOrCreateBorderStyle();
                bs.setWidth(1);
              } else {
                mk.dict.delete(PDFName.of('BC'));
                const bs = w.getBorderStyle();
                if (bs) bs.setWidth(0);
              }
            });
            
            if (field.type === 'text') {
              fObj.updateAppearances(fontNormal);
            } else if (field.type === 'checkbox') {
              fObj.updateAppearances();
            }
          } catch(e) {
            console.warn('[Export] Could not apply some styles to form field:', e);
          }
        };
  
        if (field.isNew) {
          if (field.type === 'text') {
            tf = form.createTextField(field.id);
            const textColor = field.color ? hexToPdfRgb(field.color) : rgb(0,0,0);
            
            const pdfjsPage = await pdfState.currentPdfDocument.getPage(field.pageNum);
            const viewport = pdfjsPage.getViewport({ scale: 1.5 });
            const [pdfX, pdfY] = viewport.convertToPdfPoint(field.x, field.y + field.height);
            const [pdfX2, pdfY2] = viewport.convertToPdfPoint(field.x + field.width, field.y);
            
            tf.addToPage(pages[field.pageNum - 1], {
              x: Math.min(pdfX, pdfX2),
              y: Math.min(pdfY, pdfY2),
              width: Math.abs(pdfX2 - pdfX),
              height: Math.abs(pdfY2 - pdfY),
              textColor: textColor
            });
            
            try {
              tf.setText(field.value);
            } catch (e) {
              // Filter non-WinAnsi characters if setting text fails
              const asciiText = field.value.replace(/[^\x00-\x7F]/g, '');
              if (asciiText) {
                tf.setText(asciiText);
              }
            }
            
            if (field.fontSize) tf.setFontSize(field.fontSize);
            try {
               if (field.description && tf.acroField) {
                   tf.acroField.setAlternativeText(field.description);
               }
            } catch(e) {}
            applyFieldStyles(tf);
          } else if (field.type === 'checkbox') {
            cb = form.createCheckBox(field.id);
            
            const pdfjsPage = await pdfState.currentPdfDocument.getPage(field.pageNum);
            const viewport = pdfjsPage.getViewport({ scale: 1.5 });
            const [pdfX, pdfY] = viewport.convertToPdfPoint(field.x, field.y + field.height);
            const [pdfX2, pdfY2] = viewport.convertToPdfPoint(field.x + field.width, field.y);
            
            cb.addToPage(pages[field.pageNum - 1], {
              x: Math.min(pdfX, pdfX2),
              y: Math.min(pdfY, pdfY2),
              width: Math.abs(pdfX2 - pdfX),
              height: Math.abs(pdfY2 - pdfY)
            });
            if (field.value === 'Yes') cb.check();
            applyFieldStyles(cb);
          }
        } else {
          if (field.type === 'text') {
            try {
              tf = form.getTextField(field.id);
              try {
                tf.setText(field.value);
              } catch (e) {
                const asciiText = field.value.replace(/[^\x00-\x7F]/g, '');
                if (asciiText) {
                  tf.setText(asciiText);
                }
              }
              if (field.fontSize) tf.setFontSize(field.fontSize);
              if (field.color) {
                const c = hexToPdfRgb(field.color);
                if (c) {
                  const da = tf.acroField.getDefaultAppearance() || '';
                  const newDa = da.replace(/[\d.]+(?:\s+[\d.]+){0,3}\s+(rg|g|k|RG|G|K)\b/g, '').trim();
                  tf.acroField.setDefaultAppearance(`${newDa} ${c.red} ${c.green} ${c.blue} rg`);
                }
              }
              applyFieldStyles(tf);
            } catch(e){}
          } else if (field.type === 'checkbox') {
            try {
              cb = form.getCheckBox(field.id);
              if (field.value === 'Yes') cb.check(); else cb.uncheck();
              applyFieldStyles(cb);
            } catch(e){}
          }
        }
      }
  
      // Write Edit Areas to PDF
      for (const area of pdfState.editAreasData) {
        const page = pages[area.pageNum - 1];
        
        // 1. Draw whiteout mask if it was created from OCR/Edit
        if (area.originalPdfX !== undefined) {
          // Calculate correctly scaled bounds using viewport transform
          const pdfjsPage = await pdfState.currentPdfDocument.getPage(area.pageNum);
          const viewport = pdfjsPage.getViewport({ scale: 1.5 });
          
          // originalX/Y are coordinates on the 1.5x scaled DOM canvas, starting from top-left
          // We need to convert them to PDF coordinates starting from bottom-left
          const [maskX, maskY] = viewport.convertToPdfPoint(area.originalX, area.originalY + area.height);
          const [maskX2, maskY2] = viewport.convertToPdfPoint(area.originalX + area.width, area.originalY);
          
          page.drawRectangle({
            x: Math.min(maskX, maskX2),
            y: Math.min(maskY, maskY2),
            width: Math.abs(maskX2 - maskX), 
            height: Math.abs(maskY2 - maskY),
            color: rgb(1, 1, 1), 
          });
        }
        
        const pdfjsPage = await pdfState.currentPdfDocument.getPage(area.pageNum);
        const viewport = pdfjsPage.getViewport({ scale: 1.5 });
        
        const [pdfX, pdfY] = viewport.convertToPdfPoint(area.x, area.y + area.height);
        const [pdfX2, pdfY2] = viewport.convertToPdfPoint(area.x + area.width, area.y);
        const exactPdfW = Math.abs(pdfX2 - pdfX);
        const exactPdfH = Math.abs(pdfY2 - pdfY);
  
        // 2. Draw background and border
        if (area.hasBg || area.hasBorder) {
          const rectOptions = {
            x: Math.min(pdfX, pdfX2),
            y: Math.min(pdfY, pdfY2),
            width: exactPdfW,
            height: exactPdfH,
          };
          if (area.hasBg && area.bgColor) rectOptions.color = hexToPdfRgb(area.bgColor);
          if (area.hasBorder && area.borderColor) {
            rectOptions.borderColor = hexToPdfRgb(area.borderColor);
            rectOptions.borderWidth = 1;
          }
          page.drawRectangle(rectOptions);
        }
  
        if (!area.text) continue;
  
        let r = 0, g = 0, b = 0;
        if (area.color) {
          r = parseInt(area.color.slice(1,3), 16) / 255 || 0;
          g = parseInt(area.color.slice(3,5), 16) / 255 || 0;
          b = parseInt(area.color.slice(5,7), 16) / 255 || 0;
        }
        
        let chosenFont = fontNormal;
        if (area.isBold && area.isItalic) chosenFont = fontBoldItalic;
        else if (area.isBold) chosenFont = fontBold;
        else if (area.isItalic) chosenFont = fontItalic;
        
        let maxWidth = exactPdfW - 2.66;
        if (maxWidth < 1) maxWidth = undefined; // Avoid invalid or negative maxWidth
  
        const textOptions = {
          x: Math.min(pdfX, pdfX2) + 1.33, 
          y: Math.min(pdfY, pdfY2) + exactPdfH - area.fontSize - 1.33, 
          size: area.fontSize || 14,
          font: chosenFont,
          color: rgb(r, g, b),
          lineHeight: (area.fontSize || 14) * 1.2,
        };
        if (maxWidth) textOptions.maxWidth = maxWidth;
  
        try {
          page.drawText(area.text, textOptions);
        } catch (e) {
          const asciiText = area.text.replace(/[^\x00-\x7F]/g, '');
          if (asciiText) {
            page.drawText(asciiText, textOptions);
          }
        }
        
        // Draw underline if needed
        if (area.isUnderline) {
          let textWidth = exactPdfW - 2.66; // Fallback width
          try {
            textWidth = chosenFont.widthOfTextAtSize(area.text || '', area.fontSize || 14);
          } catch(e) {
            // If font doesn't support the characters, fallback to full width or estimated width
            textWidth = (area.text || '').length * (area.fontSize || 14) * 0.8;
          }
          
          const underlineY = textOptions.y - 2;
          page.drawLine({
            start: { x: textOptions.x, y: underlineY },
            end: { x: textOptions.x + Math.min(textWidth, exactPdfW - 2.66), y: underlineY },
            thickness: 1,
            color: rgb(r, g, b)
          });
        }
      }
      
      console.log('[Export] All annotations and forms applied, saving PDF bytes...');
      const pdfBytes = await pdfDoc.save();
      if (currentTab) markOfflineExperimentalVersion(currentTab);
      if (window.showToast) {
        window.showToast('离线实验导出已生成：结果仅为本地版本，不能作为后端文档结果。');
      }
      const localExportFilename = 'offline-experimental-export.pdf';
      
      console.log('[Export] PDF saved. Checking environment...');
      
      try {
        if (window.showSaveFilePicker) {
          console.log('[Export] Using showSaveFilePicker API...');
          try {
            const handle = await window.showSaveFilePicker({
              suggestedName: localExportFilename,
              types: [{
                description: 'PDF Document',
                accept: {'application/pdf': ['.pdf']},
              }],
            });
            const writable = await handle.createWritable();
            await writable.write(pdfBytes);
            await writable.close();
            console.log('[Export] File saved successfully via File System Access API.');
          } catch (savePickerErr) {
            if (savePickerErr.name === 'AbortError') {
              console.log('[Export] User aborted the save file picker.');
              throw savePickerErr; // Abort export cleanly
            } else if (savePickerErr.name === 'SecurityError' || savePickerErr.message.includes('Cross origin')) {
              console.warn('[Export] showSaveFilePicker blocked by iframe/sandbox policy. Falling back to direct download...');
              // Fallback immediately
              const blob = new Blob([pdfBytes], { type: 'application/pdf' });
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              a.download = localExportFilename;
              document.body.appendChild(a);
              a.click();
              document.body.removeChild(a);
              setTimeout(() => URL.revokeObjectURL(url), 1000);
            } else {
              throw savePickerErr;
            }
          }
        } else {
          console.log('[Export] showSaveFilePicker not supported. Initiating direct download fallback...');
          const blob = new Blob([pdfBytes], { type: 'application/pdf' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = localExportFilename;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
      } catch (saveErr) {
        if (saveErr.name === 'AbortError') {
          console.log('[Export] Export process was aborted.');
        } else {
          console.error('[Export] Save operation failed:', saveErr);
          throw saveErr;
        }
      }
      
      console.log('[Export] Export process finished successfully.');
  };

  return { exportPdfOffline };
};
