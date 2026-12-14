# Lumina Box 用户指南 / User Guide

在 **耗材管理 → Lumina Box** 中，一次采集一种耗材，完成后保存到耗材库，
即可在图像转换中选用。

Open **Material Management → Lumina Box**, collect one filament, and save its
profile to the material library for image conversion.

## 准备样片 / Prepare samples

颜色层厚度为 **0.08、0.16、0.24、0.32、0.64、1.28、2.00 mm**。
每档分别使用白色、黑色耗材作背板，共十四张。整张样片总厚为 **3.00 mm**，
背板厚度为 3.00 mm 减去颜色层厚度。测量时请将样片的**外观面朝上**，背板朝下。

Print each of the seven overlay thicknesses on white and black filament backings,
making fourteen samples. Every complete sample is **3.00 mm** thick. The backing
fills the remaining thickness. Measure with the **visible face up** and the backing down.

首次使用时设置背板，采集白叠黑、黑叠白各七档，以及 3 mm 纯白、纯黑参考片。
之后为其他耗材复用这组背板。已有黑白底采集记录可以直接继续使用。

For the initial backing setup, measure seven white-on-black and seven
black-on-white samples, plus bare 3 mm white and black references. Reuse the
setup for subsequent filaments. Existing backed-gradient readings can be resumed.

## 采集与使用 / Capture and use

1. 在功能选择页点击 **采集新耗材**，填写名称、品牌、材质，分别核对白底和黑底的品牌与名称，点击 **开始采集**。
2. 点击 **连接 Lumina Box**，在表格中选中样片，在设备上选择对应厚度，
   使用 **Reflect** 测量。也可以手动输入 XYZ。
3. 读数自动保存。重测同一格时，之前的读数仍可查看和选用。
4. 完成十四格后点击 **计算耗材数据**，选择保存高精度档案、通用档案或两种档案。保存成功后可以直接 **采集下一种耗材**。
5. 在耗材库点击 **用于图像转换**，选择一起使用的耗材，以及打印的实际
   背板材料和厚度，再预览、生成。

Choose **Capture a new material**. Check the brand and name of each backing,
then select **Start measuring**. Connect the Box, select a table cell and measure with
**Reflect** at the matching thickness. Manual XYZ entry is also available.
Readings save automatically, including previous measurements. Complete the
fourteen cells, calculate filament data and save the high-precision profile,
the universal profile or both. You can then select **Measure another filament**.
To use a saved profile, choose **Use in image
conversion**, select the other filaments and physical backing, then preview
and generate.

耗材库支持修改名称、品牌、重新采集和导入导出。导出的档案带有原始读数，
在另一台电脑导入后也能继续采集。

The library supports identity edits, resumed collection, import and export.
Exported profiles retain their original readings for continuing on another computer.

## 连接中断后 / After an interruption

如果能选到串口却收不到应答，先确认使用原生 USB 口和支持双向 v3 的固件。
如果仪器反复从系统设备列表中消失，先核对待补收数据。确认可以断电后，
用已验证可传输数据的线直连电脑，尝试另一个 USB 接口。连接不稳定时请勿更新固件。

If the port opens without a response, check for a native USB connection and
two-way v3 firmware. If the device keeps disappearing from the system, check
for pending readings before disconnecting power. Try a known working data cable
directly connected to another USB port. Avoid firmware updates on an unstable link.

使用支持双向 v3 的原生 USB 口，等 Studio 显示已连接再测量。短暂断线时保持仪器供电，
留在原批次等待自动重连。若仍有未保存记录，先重试保存，再按需点击 **补收未确认数据**。
确认已保存再换样片配方、耗材或背板。Box 最多暂存 32 条未确认读数，断电会清空暂存。
如有重启或缓存溢出提示，请核对记录，只补测缺失的样片。
如需更换仪器，先确认两台仪器都没有待补收的读数。提示仪器不符时，
点击 **新建批次并连接**，选择新仪器。之前保存的记录会保留。

Use the native USB port with v3 firmware and wait for the connected status.
Keep the Box powered and stay in the same batch during automatic recovery.
Retry failed saves, then use **Retry pending readings** if needed. Check that
the reading was saved before changing recipe, material or backing. The Box holds
up to 32 unconfirmed readings in RAM. After a restart or overflow, check the
saved records and remeasure any missing samples.
To switch devices, check both for pending readings first. When Studio reports
a different Box, choose **Start new batch and connect** and select the new
instrument. Previously saved records remain available.
