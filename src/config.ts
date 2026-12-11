import _ from 'lodash'

const publicPath = _.get(window, 'config.publicPath', '')
const clientURL = `${window.location.protocol}//${window.location.host}${publicPath}`
const apiURL = _.get(window, 'config.apiURL', clientURL)
const appTitle = () => _.get(window, 'config.appTitle', 'FAIR Data Point')
const appTitleShort = () => _.get(window, 'config.appTitle', 'FDP')
const appSubtitle = () => _.get(window, 'config.appSubtitle', 'Metadata for machines')
const isIndex = () => _.get(window, 'config.index', false)
const persistentURL = () => _.get(window, 'config.persistentURL', apiURL)
// Base URL of the stage-fdp-extractor service
// (proxied by the client's nginx, so under the public path)
const extractorURL = _.get(window, 'config.extractorURL', `${publicPath}/excel-extraction`)
const dateFormat = 'DD-MM-Y'
const dateTimeFormat = 'DD-MM-Y, HH:mm:ss'
const defaultPageSize = 5
const contentPageSizes = [10, 25, 50, 100]
const defaultContentPageSize = 25

export default {
  apiURL,
  appSubtitle,
  appTitle,
  appTitleShort,
  clientURL,
  dateFormat,
  contentPageSizes,
  dateTimeFormat,
  defaultContentPageSize,
  defaultPageSize,
  extractorURL,
  isIndex,
  persistentURL,
  publicPath,
}
